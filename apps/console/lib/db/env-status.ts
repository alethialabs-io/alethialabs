// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Guarded env-status transitions (compare-and-swap). project_environments.status used to be
// written with bare `db.update(...).set({ status })` from several racing places (the runner
// status callback, finalizeDeployment, maybeAutoHeal, the enqueue actions). With no precondition,
// a late DEPLOY-SUCCESS arriving after a DESTROY had already moved an env to DESTROYED silently
// clobbered DESTROYED→ACTIVE (last-writer-wins state corruption).
//
// Every status write now routes through `setEnvStatus` / `transitionEnv`, which call the
// `set_env_status` CAS RPC (programmables.sql): a single indexed UPDATE gated on the current
// status ∈ expected_from[]. The RPC returns whether a row moved; FALSE means the env wasn't in a
// legal from-state, so the transition was correctly rejected. On a rejection we log + alert and
// (for runner callbacks) DO NOT throw — a lost race must never fail a status callback.
//
// NB (B2c backstop, separate task): a *dropped-but-legal* update (the transition table below being
// too narrow) would leave job=SUCCESS / env=stale. The log + `system.project.status_conflict`
// alert here make that drift visible; a reconciler that converges env-status to the latest terminal
// job is the backstop and is intentionally NOT built here.

import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { projectEnvironments } from "@/lib/db/schema/project-environments";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { log } from "@/lib/observability/log";

/** Either the RLS-bypassing service Db or an owner-scoped transaction — both expose `execute`. */
export type EnvStatusDb = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** A legal env-status transition: the set of statuses it may move FROM, and the status it moves TO. */
export interface EnvTransition {
	from: ProjectStatus[];
	to: ProjectStatus;
}

/**
 * The legal env-status transition table, keyed by the flow context that drives it. Derived from the
 * real (job_type × job_status × current_env_status) flows in the codebase — the single source of
 * truth for the `expected_from[]` every caller passes, so the state machine is documented + testable.
 *
 * Runner-callback contexts (deploy/plan/destroy lifecycle) fire from the job-status route as a job
 * moves PROCESSING → SUCCESS/FAILED. Enqueue contexts fire from the user-driven server actions in
 * projects.ts / reconcile.ts as a new job is queued.
 */
export const ENV_TRANSITIONS = {
	// ── Enqueue (user-driven server actions; a new job is queued → env QUEUED). Excludes the
	// in-flight states (QUEUED/PROVISIONING/DESTROYING) so a double-enqueue is rejected.
	enqueuePlan: { from: ["DRAFT", "ACTIVE", "FAILED", "DESTROYED"], to: "QUEUED" },
	enqueueDeploy: { from: ["DRAFT", "ACTIVE", "FAILED", "DESTROYED"], to: "QUEUED" },
	// Destroy is a teardown — allow it from any non-terminal-destroyed live state (incl. a
	// half-provisioned PROVISIONING env), but not from an already-DESTROYED one.
	enqueueDestroy: { from: ["DRAFT", "ACTIVE", "FAILED", "PROVISIONING"], to: "QUEUED" },
	// Auto-heal re-applies the last-deployed design; only ever off a settled (non-in-flight) env.
	enqueueAutoHeal: { from: ["ACTIVE", "FAILED", "DRAFT"], to: "QUEUED" },

	// ── DEPLOY lifecycle (runner callbacks).
	deployStart: { from: ["QUEUED", "PROVISIONING"], to: "PROVISIONING" },
	deploySuccess: { from: ["PROVISIONING", "QUEUED"], to: "ACTIVE" },
	deployFailed: { from: ["QUEUED", "PROVISIONING"], to: "FAILED" },

	// ── PLAN lifecycle (runner callbacks). A plan applies nothing, so on success it returns the env to
	// the resting state it had: DRAFT for one that was never deployed (or was torn down), ACTIVE for
	// one whose infrastructure runs (#9424). Which of the two is decided by `planSuccessContext` from
	// the env's deploy stamp. Before #9424 every successful plan moved the env to DRAFT, so a deployed
	// environment whose cluster kept running and billing read "Draft" with nothing said to exist.
	// It never leaves QUEUED via a PROCESSING callback.
	planSuccess: { from: ["QUEUED", "PROVISIONING"], to: "DRAFT" },
	planSuccessDeployed: { from: ["QUEUED", "PROVISIONING"], to: "ACTIVE" },
	// A never-deployed environment whose DEPLOY began applying and never succeeded (#9449): it carries
	// no deploy stamp, yet the failed apply may have left cloud resources that bill. It goes back to
	// the FAILED its deploy left it in, the one status the console reads as "may hold resources"
	// (components/environments/environment-status.ts `mayHoldResources`), never to an idle DRAFT.
	planSuccessPartial: { from: ["QUEUED", "PROVISIONING"], to: "FAILED" },
	planFailed: { from: ["QUEUED", "PROVISIONING"], to: "FAILED" },

	// ── DESTROY lifecycle (runner callbacks).
	// ACTIVE is in the from-set to close the destroy-vs-provision race tail: if a straggler
	// DEPLOY-SUCCESS resurrects an env to ACTIVE (its QUEUED state let deploySuccess win) while a
	// DESTROY job for it is already in flight, the destroy's PROCESSING callback must still be able to
	// drive ACTIVE→DESTROYING — otherwise the destroy tears down the infra but leaves the env stuck
	// ACTIVE with nothing behind it. A destroyStart only ever fires for an env whose DESTROY was
	// enqueued, so accepting ACTIVE here can't clobber an unrelated live env.
	destroyStart: { from: ["QUEUED", "PROVISIONING", "ACTIVE"], to: "DESTROYING" },
	// The clobber fix: DESTROYED is NOT in any deploy*/plan* from-set, so a late DEPLOY-SUCCESS
	// (deploySuccess: PROVISIONING|QUEUED → ACTIVE) can never move a DESTROYED env back to ACTIVE.
	destroySuccess: { from: ["DESTROYING", "QUEUED"], to: "DESTROYED" },
	destroyFailed: { from: ["QUEUED", "DESTROYING"], to: "FAILED" },

	// ── A person's "Mark as destroyed" on a cluster found deleted outside Alethia (#6736,
	// app/server/actions/missing-cluster.ts): no job, no cloud call. Only off a SETTLED env — never
	// one with a job in flight (QUEUED/PROVISIONING/DESTROYING), whose runner will write the outcome.
	markDestroyed: { from: ["ACTIVE", "FAILED", "DRAFT"], to: "DESTROYED" },

	// ── A person's release (#6927): Alethia stops managing the environment and destroys nothing.
	// Only off a SETTLED env, like markDestroyed: a runner in flight holds the state lock and will
	// write its own outcome. DRAFT stays in the set because, until #9424, a successful plan moved a
	// DEPLOYED env back to DRAFT, so rows written then can still sit at DRAFT over running
	// infrastructure. RELEASED is in no from-set at all, so every enqueue on a released env is
	// refused by the CAS — it is terminal.
	release: { from: ["ACTIVE", "FAILED", "DRAFT"], to: "RELEASED" },
} satisfies Record<string, EnvTransition>;

/**
 * What an environment may hold in the cloud, as far as where a plan settles it is concerned (#9449).
 * - `deployed` — its `last_deployed_at` is set: a DEPLOY success stamps it, a DESTROY success and
 *   "Mark as destroyed" clear it. Its infrastructure runs.
 * - `partial` — no deploy stamp, but a DEPLOY on it began applying and never succeeded, and no DEPLOY
 *   or DESTROY succeeded after it (`partialDeploySql`). Part of the design may exist and bill.
 * - `none` — never deployed, or torn down since.
 */
export type EnvFootprint = "deployed" | "partial" | "none";

/**
 * The transition a successful (or benignly cancelled) PLAN settles its environment with. A plan
 * changes no infrastructure, so it returns the environment to the resting state its footprint says:
 * ACTIVE when deployed (#9424), FAILED when a failed first deploy may have left resources (#9449), and
 * DRAFT only when nothing was ever applied, or everything applied was torn down.
 */
export function planSuccessContext(
	footprint: EnvFootprint,
): "planSuccess" | "planSuccessDeployed" | "planSuccessPartial" {
	switch (footprint) {
		case "deployed":
			return "planSuccessDeployed";
		case "partial":
			return "planSuccessPartial";
		case "none":
			return "planSuccess";
		default: {
			const unhandled: never = footprint;
			return unhandled;
		}
	}
}

/** Folds the two witnesses into a footprint; the deploy stamp wins over a partial apply. */
export function envFootprint(deployed: boolean, partialDeploy: boolean): EnvFootprint {
	if (deployed) return "deployed";
	return partialDeploy ? "partial" : "none";
}

/**
 * SQL boolean: whether the environment `envId` may hold resources from a DEPLOY that began applying
 * and ENDED without success — FAILED or CANCELLED; one still in flight is not partial — with no
 * DEPLOY or DESTROY on it succeeding afterwards (#9449). "Began applying" is the job's own record:
 * the runner posts `apply_started_at` into `execution_metadata` the moment its stage reaches
 * `tofu apply` (#5162, runner.go watchApplyStart), and a cancel that tore down a started apply sets `orphan_risk`. A later successful DEPLOY adopted whatever the failed one
 * left (same state) and stamped `last_deployed_at`; a later successful DESTROY tore it down.
 *
 * Boundary, stated so nobody widens it by accident: the watcher polls once a second, so an apply that
 * fails inside its first poll carries no `apply_started_at` and reads as `none`; and "Mark as
 * destroyed" writes no job, so an environment marked destroyed after a failed first deploy still reads
 * `partial` — the conservative direction.
 */
export function partialDeploySql(envId: SQLWrapper): SQL<boolean> {
	return sql<boolean>`exists (
		select 1 from public.jobs d
		where d.environment_id = ${envId}
		  and d.job_type = 'DEPLOY'
		  -- ENDED without success. A deploy still running carries apply_started_at from the moment
		  -- its apply begins, and "<> 'SUCCESS'" counted it: a first deploy read "partially deployed,
		  -- the last deploy failed part-way" while it was applying (beta-az, 2026-12-22).
		  and d.status in ('FAILED', 'CANCELLED')
		  and (d.execution_metadata->>'apply_started_at' is not null
		       or d.execution_metadata->>'orphan_risk' = 'true')
		  and not exists (
		    select 1 from public.jobs s
		    where s.environment_id = ${envId}
		      and s.job_type in ('DEPLOY', 'DESTROY')
		      and s.status = 'SUCCESS'
		      and s.created_at > d.created_at
		  )
	)`;
}

/**
 * SQL boolean: whether the environment `envId` was TORN DOWN — a DESTROY on it succeeded and no
 * DEPLOY on it succeeded afterwards. The environment's own job history decides, not a column a
 * deploy once wrote: `deployed_config_hash` used to survive a successful destroy, and the board read
 * a destroyed environment as "Cluster deployed · Up to date" (beta run 2026-12-21, beta-r3).
 *
 * What depends on it: a torn-down environment has no deployed design (its fingerprint is stale), and
 * the drift and security postures recorded before the teardown describe infrastructure that no
 * longer exists. "Mark as destroyed" writes no job; it clears the stamp and the fingerprint itself.
 *
 * `envId` must be an expression that names the environment unambiguously inside this subquery: a
 * bound parameter, or a TABLE-QUALIFIED column (`sql.raw('"environment_drift"."environment_id"')`) —
 * drizzle renders a bare column unqualified, and here a bare `environment_id` is `jobs`'s own.
 */
export function tornDownSql(envId: SQLWrapper): SQL<boolean> {
	return sql<boolean>`exists (
		select 1 from public.jobs t
		where t.environment_id = ${envId}
		  and t.job_type = 'DESTROY'
		  and t.status = 'SUCCESS'
		  and not exists (
		    select 1 from public.jobs s
		    where s.environment_id = ${envId}
		      and s.job_type = 'DEPLOY'
		      and s.status = 'SUCCESS'
		      and s.created_at > t.created_at
		  )
	)`;
}

/** `project_environments.id`, table-qualified, for a correlated `tornDownSql` over that table. */
export const ENV_ID_COLUMN = sql.raw(`"project_environments"."id"`);

/**
 * SQL text: the environment's deployed-design fingerprint, or NULL once it was torn down. Every
 * reader that asks "is it deployed, and is the design ahead of it" reads this instead of the raw
 * `deployed_config_hash`, so a row written before the destroy path cleared the column still answers
 * "not deployed". For a select over `project_environments` (unaliased).
 */
export function liveDeployedHashSql(): SQL<string | null> {
	return sql<string | null>`case when ${tornDownSql(ENV_ID_COLUMN)} then null else "project_environments"."deployed_config_hash" end`;
}

/** Reads an environment's footprint (see `EnvFootprint`); a missing environment reads `none`. */
export async function readEnvFootprint(db: Pick<Db, "select">, envId: string): Promise<EnvFootprint> {
	const [row] = await db
		.select({
			last_deployed_at: projectEnvironments.last_deployed_at,
			// The id is bound as a parameter, not passed as the column: drizzle renders a column in a
			// select-list `sql` unqualified, and inside this subquery a bare "id" would resolve to jobs.id.
			partial: partialDeploySql(sql`${envId}::uuid`),
		})
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, envId))
		.limit(1);
	return envFootprint(row?.last_deployed_at != null, row?.partial === true);
}

/**
 * A user-driven enqueue was refused because the env is not in a legal from-state for it — almost
 * always because another job on it is still QUEUED / PROVISIONING / DESTROYING. It is a CONFLICT
 * with the resource's current state, not a server fault: the request was well-formed and will
 * succeed once the in-flight job settles. Typed so an HTTP edge can answer 409 without matching on
 * the message text (a reworded message would silently turn it back into a 500).
 */
export class EnvStateConflictError extends Error {
	/** The transition-table context that was refused, e.g. "enqueueDeploy". */
	readonly context: EnvTransitionContext;
	/** The environment whose state refused it, when the throw site knows it. POST /api/jobs reads
	 *  it to name the job in flight there in its 409 (#9419). */
	readonly environmentId: string | null;

	/** Builds the conflict for the refused transition `context` on `environmentId`. */
	constructor(context: EnvTransitionContext, environmentId: string | null = null) {
		super(
			"Environment is not in a valid state for this operation — a job may already be in progress.",
		);
		this.name = "EnvStateConflictError";
		this.context = context;
		this.environmentId = environmentId;
	}
}

/** A key of the transition table — the flow context a caller passes to `transitionEnv`. */
export type EnvTransitionContext = keyof typeof ENV_TRANSITIONS;

/** Extra context for the structured log + conflict alert emitted when a transition is rejected. */
export interface EnvStatusMeta {
	/** The flow context (transition-table key), for the log/alert. */
	context?: EnvTransitionContext | string;
	/** Org that owns the env — required to fan out the `system.project.status_conflict` alert. */
	orgId?: string | null;
	projectId?: string | null;
	/**
	 * Suppress the warn + `system.project.status_conflict` alert on a rejected CAS. For callers
	 * where a lost race is EXPECTED and benign — the env-status convergence backstop
	 * (lib/reconcile/converge.ts) speculatively CASes many envs each tick and treats a rejection as
	 * "already settled / not mine", so it must not alert-storm. User-driven + runner-callback
	 * transitions leave this off so genuine conflicts stay visible.
	 */
	silent?: boolean;
}

/**
 * Compare-and-swap an environment's status: move it to `to` only if its current status is one of
 * `from`. Returns whether a row actually moved. On a rejection (FALSE — the env wasn't in a legal
 * from-state, i.e. a lost race) it emits a structured warn + a `system.project.status_conflict`
 * alert and returns FALSE; it never throws, so a runner status callback can't fail on a lost race.
 * The caller decides what a FALSE means for it (a user-facing enqueue may choose to roll back).
 */
export async function setEnvStatus(
	db: EnvStatusDb,
	envId: string,
	from: ProjectStatus[],
	to: ProjectStatus,
	jobId: string | null,
	meta?: EnvStatusMeta,
): Promise<boolean> {
	// Bind the from-set as a single Postgres array-literal string, NOT a raw JS array. Drizzle's
	// sql`` expands an interpolated JS array into a ($1, $2, …) parameter LIST (a record), and
	// `(rec)::text[]` is an illegal cast (42846: cannot cast type record to text[]) — so the CAS
	// failed against real Postgres even though the mocked unit tests passed. A `'{A,B}'::text[]`
	// literal binds as one text param and casts cleanly. ProjectStatus values are fixed uppercase
	// enum tokens (no commas/quotes/backslashes), so the brace-join needs no escaping.
	const fromArray = `{${from.join(",")}}`;
	const rows = await db.execute<{ updated: boolean }>(
		sql`select public.set_env_status(${envId}::uuid, ${fromArray}::text[], ${to}::text, ${jobId}::uuid) as updated`,
	);
	const updated = Boolean(rows[0]?.updated);

	if (!updated && !meta?.silent) {
		log.warn("env-status transition rejected (CAS lost race)", {
			job_id: jobId ?? undefined,
			org_id: meta?.orgId ?? undefined,
			env_id: envId,
			project_id: meta?.projectId ?? undefined,
			context: meta?.context,
			expected_from: from,
			attempted_to: to,
		});
		if (meta?.orgId) {
			emitAlertEventSafe(meta.orgId, "system.project.status_conflict", {
				title: "Environment status conflict",
				summary: `Rejected ${meta?.context ?? "transition"} → ${to}: env was not in [${from.join(", ")}]`,
				severity: "warning",
				resource_type: "project",
				resource_id: envId,
				project_id: meta?.projectId ?? undefined,
				job_id: jobId ?? undefined,
			});
		}
	}
	return updated;
}

/**
 * Applies a named transition from `ENV_TRANSITIONS` — the preferred entry point, so callers pass a
 * flow context (e.g. "deploySuccess") instead of an ad-hoc from-set. Returns whether the env moved.
 */
export async function transitionEnv(
	db: EnvStatusDb,
	envId: string,
	context: EnvTransitionContext,
	jobId: string | null,
	meta?: Omit<EnvStatusMeta, "context">,
): Promise<boolean> {
	const t = ENV_TRANSITIONS[context];
	return setEnvStatus(db, envId, t.from, t.to, jobId, { ...meta, context });
}
