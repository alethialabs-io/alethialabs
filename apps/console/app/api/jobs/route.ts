// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { type SQL, and, desc, eq, inArray, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
	destroyProject,
	planProject,
	provisionProject,
} from "@/app/server/actions/projects";
import { destroyRunner } from "@/app/server/actions/runners";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { PlanBindingError } from "@/lib/approvals/plan-binding";
import { ApplyAuthorizationError } from "@/lib/approvals/types";
import { getActiveScope } from "@/lib/auth/scope";
import { CloudNotOfferedError } from "@/lib/cloud-providers/availability";
import { getPdp } from "@/lib/authz";
import { runWithActor } from "@/lib/authz/actor-context";
import { actorWithCredential, personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import {
	assertMintingProfileStillMember,
	authorizeCli,
	ensureCliOrgAccess,
	insufficientScope,
	withServiceTokenCeiling,
} from "@/lib/authz/guard";
import { INSUFFICIENT_SCOPE, PROJECT_NOT_PERMITTED } from "@/lib/authz/scope-ceiling";
import {
	assertRunnerInOrg,
	personalRunnerArm,
} from "@/lib/authz/runner-org";
import { type Actor, type CredentialKind, ForbiddenError } from "@/lib/authz/types";
import { readCliAgentMark } from "@/lib/agents/cli-agent";
import { type CliTokenPayload, verifyCliToken } from "@/lib/cli/auth";
import { claimCliIdempotency, withCliIdempotency } from "@/lib/cli/idempotency";
import {
	type CursorScope,
	cursorKey,
	paginate,
	parsePageOpts,
} from "@/lib/cli/paging";
import { type CliCaller, credentialOf } from "@/lib/cli/providers";
import { cliJson } from "@/lib/cli/respond";
import { getServiceDb } from "@/lib/db";
import { EnvStateConflictError } from "@/lib/db/env-status";
import { redactJobRow } from "@/lib/jobs/redact-snapshot";
import { FabricHasLiveTenantsError } from "@/lib/queries/destroy-tree";
import { driftFound, JOB_DRIFT_STATUS, queryJobsAttention } from "@/lib/queries/jobs";
import { cloudIdentities, jobs, runners, projects } from "@/lib/db/schema";
import { actorIdentityWhere } from "@/lib/runners/claim-identity";
import {
	cliJobResponse,
	cliJobsPageResponse,
} from "@/lib/validations/cli-contract";

// Job types the CLI is allowed to queue through this endpoint (a subset of the
// full provision_job_type enum — runner-lifecycle types are created elsewhere).
type CreatableJobType = "DEPLOY" | "DESTROY" | "PLAN" | "DESTROY_RUNNER";

/**
 * The organization a verified CLI call is scoped to: a service token's own pin, else the org a
 * human named with `X-Alethia-Org` (the CLI's `--org`), else none.
 *
 * A `switch` over the closed union rather than `pin ?? header`, and the difference is not style.
 * `??` falls back on null and undefined ONLY, so under the old `pinnedOrg` — a raw string read
 * straight off the payload — a pin of `""` was not null, the header was never consulted, and
 * `headerOrg || undefined` one line down then turned it into `undefined`: the call resolved the
 * MINTER'S DEFAULT ORG, and both membership branches, testing those same two falsy strings, were
 * skipped. {@link credentialOf} removes the input at the source (a blank pin is refused, never
 * demoted to a session), so this function no longer has to know any of that to be right.
 */
function scopedOrgOf(caller: CliCaller, req: Request): string | undefined {
	switch (caller.credential) {
		case "service_token":
			return caller.pinnedOrg;
		case "session":
			// `|| undefined`, not `?? undefined`: a header of `""` or `"   "` is a human who typed
			// nothing, and `getActiveScope(userId, "")` would look up an org that cannot exist.
			return req.headers.get("X-Alethia-Org")?.trim() || undefined;
		default: {
			// A THIRD CREDENTIAL KIND STOPS THE BUILD HERE. Without this arm it would not: the
			// declared return type already contains `undefined`, so a switch that answers for
			// fewer kinds than exist still type-checks, and the new kind would silently scope to
			// no org — the wide answer, arrived at by falling off the end instead of by a ternary.
			const unhandled: never = caller;
			return unhandled;
		}
	}
}

/**
 * The credential kind the server actions see for a verified CLI call: what is bound on the
 * `Actor` this route hands to `runWithActor`.
 *
 * A device login is `cli_session`, not `session`: it is a stored token, not a person at the
 * console, and the actions that queue an apply or a destroy are told which
 * (`requireApplyAuthorization`, lib/approvals/types.ts). Every identity rule treats the two alike
 * (`personalIdentityAuthor`).
 *
 * This is the ACTOR's kind only. The route's own decisions — which org, which membership
 * question, which runner arm — keep reading `caller.credential`, the two-member CLI union.
 */
function actorCredentialOf(caller: CliCaller): CredentialKind {
	switch (caller.credential) {
		case "service_token":
			return "service_token";
		case "session":
			return "cli_session";
	}
}

/**
 * The sentence a DEPLOY that names no plan is refused with on this route. A current CLI never sends
 * one (`alethia project deploy` previews first and deploys that plan), so the caller is an older CLI
 * or a script: it names both ways forward.
 */
const CLI_PLAN_REQUIRED =
	"A deploy applies a reviewed plan. Upgrade the Alethia CLI, whose `alethia project deploy` previews the environment first, or run `alethia project preview --wait` and then `alethia project deploy --latest-plan`.";

/**
 * The actor this route acts as, with a service token's scope ceiling attached (lib/authz/scope-ceiling.ts),
 * so every decision the server actions ask through `runWithActor` — plan, deploy, destroy — is held to
 * the token's scopes and project list, as on every route that goes through `authorizeCli`. A session
 * has no ceiling. `null` is a service token whose limit cannot be read, which is refused.
 */
function ceiledActor(actor: Actor, caller: CliCaller, payload: CliTokenPayload): Actor | null {
	switch (caller.credential) {
		case "service_token":
			return withServiceTokenCeiling(actor, payload);
		case "session":
			return actor;
		default: {
			const unhandled: never = caller;
			return unhandled;
		}
	}
}

/** True when a refusal came from the credential's scope ceiling rather than the person's grants. */
function isCeilingRefusal(e: ForbiddenError): boolean {
	return e.reason === INSUFFICIENT_SCOPE || e.reason === PROJECT_NOT_PERMITTED;
}

/**
 * Loads the runner a CLI `DESTROY_RUNNER` names, or null when this caller may not destroy it.
 *
 * Admitted: a self-operated runner of the active org, or — when `personalOrgId` is passed — the
 * caller's own pre-#3874 runner, stamped into their personal org (`org_id = user_id = caller`).
 * A managed runner (no org) is the platform's and is never a target. `legacyPersonal` says which
 * arm admitted it, because the executor check reads it.
 */
async function loadDestroyTarget(
	db: ReturnType<typeof getServiceDb>,
	runnerId: string,
	orgId: string,
	personalOrgId: string | undefined,
): Promise<{ cloud_identity_id: string | null; legacyPersonal: boolean } | null> {
	const [row] = await db
		.select({
			org_id: runners.org_id,
			user_id: runners.user_id,
			cloud_identity_id: runners.cloud_identity_id,
		})
		.from(runners)
		.where(eq(runners.id, runnerId))
		.limit(1);
	if (!row || row.org_id === null) return null;
	if (row.org_id === orgId) {
		return { cloud_identity_id: row.cloud_identity_id, legacyPersonal: false };
	}
	if (
		personalOrgId !== undefined &&
		row.org_id === personalOrgId &&
		row.user_id === personalOrgId
	) {
		return { cloud_identity_id: row.cloud_identity_id, legacyPersonal: true };
	}
	return null;
}

/** The job statuses that hold an environment: a job in one of them is "in flight". */
const IN_FLIGHT_STATUSES = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/** The job a refused enqueue found in flight on its environment, as a 409 names it. */
interface InFlightJob {
	job_id: string;
	job_type: string;
	status: string;
}

/**
 * The newest job in flight on `environmentId`, read inside the caller's org and the project the
 * caller was just authorized to act on (the action's `authorize` ran before its env-status CAS
 * refused), so the 409 can name it without reaching past what the caller may see. Best-effort: a
 * failed read answers null, and the refusal is still a 409.
 */
async function inFlightJobOn(
	db: ReturnType<typeof getServiceDb>,
	scope: { orgId: string; projectId: string; environmentId: string },
): Promise<InFlightJob | null> {
	try {
		const [row] = await db
			.select({ job_id: jobs.id, job_type: jobs.job_type, status: jobs.status })
			.from(jobs)
			.where(
				and(
					eq(jobs.org_id, scope.orgId),
					eq(jobs.project_id, scope.projectId),
					eq(jobs.environment_id, scope.environmentId),
					inArray(jobs.status, [...IN_FLIGHT_STATUSES]),
				),
			)
			.orderBy(desc(jobs.created_at))
			.limit(1);
		return row ?? null;
	} catch {
		return null;
	}
}

/**
 * The 409 body of an enqueue the env-status CAS refused (#9419): the sentence every client already
 * shows, followed by which verb was refused and the job in flight, and the same facts as fields —
 * `event` (the refused transition, e.g. `enqueueDeploy`), `environment_id` and `in_flight` — so a
 * client can tell a plan in flight from a destroy in flight without parsing the sentence. No field
 * carries a snapshot, a log or a credential.
 */
function envStateConflictBody(
	e: EnvStateConflictError,
	jobType: CreatableJobType,
	environmentId: string | null,
	inFlight: InFlightJob | null,
) {
	const detail = inFlight
		? `${inFlight.job_type} job ${inFlight.job_id} is ${inFlight.status} on this environment.`
		: "No job is in flight on this environment, so its current status does not allow it.";
	return {
		error: `${e.message} The ${jobType} was refused (${e.context}): ${detail}`,
		code: "env_state_conflict",
		event: e.context,
		environment_id: environmentId,
		in_flight: inFlight,
	};
}

/** Narrows an untrusted body value to a CreatableJobType (no cast). */
function parseJobType(v: unknown): CreatableJobType | null {
	switch (v) {
		case "DEPLOY":
		case "DESTROY":
		case "PLAN":
		case "DESTROY_RUNNER":
			return v;
		default:
			return null;
	}
}

/**
 * Queues a provisioning job for the CLI user, snapshotting the project config.
 *
 * PLAN/DEPLOY/DESTROY delegate to the same server actions the console uses
 * (planProject/provisionProject/destroyProject) under the caller's actor
 * (runWithActor — the MCP seam), so a CLI-queued job freezes the SAME nested
 * `buildConfigSnapshot` shape (provider, environment_stage, cluster, dns,
 * addons, placement-resolved components) the Go runner deserializes into
 * ProjectConfig — a nested, placement-resolved snapshot, not a flat per-table row.
 *
 * TENANCY (#3874). Every verb resolves the caller's org before it branches, and the
 * DESTROY_RUNNER job is stamped with `jobs.org_id` EXPLICITLY (the console's `destroyRunner`
 * action writes `actor.orgId`) rather than letting the `set_org_id_from_project` trigger fall
 * through. On `getServiceDb()` — a role that
 * bypasses RLS and sets no `app.current_org` — that fallback stamps `NEW.user_id`, so a
 * member of a Teams org filed runner jobs into a personal tenancy nobody looks at. The
 * stamp is always the active org. `claim_next_job` carries the narrow compatibility for
 * pre-#3874 caller-owned runners, so quota, visibility, evidence, and lifecycle serialization
 * remain attached to the tenant where the action was authorized.
 * PLAN/DEPLOY/DESTROY are unaffected: they insert through the server actions under
 * `withActorScope`, where the GUC is set and the job derives its org from its project.
 */
async function queueJob(req: Request) {
	const { payload, error: authError } = await verifyCliToken(req);
	if (authError) return authError;

	const userId = payload?.sub;
	if (!userId) {
		return NextResponse.json(
			{ error: "Invalid token payload" },
			{ status: 401 },
		);
	}

	try {
		const body = await req.json();
		const {
			job_type,
			configuration_id,
			config_snapshot,
			assigned_runner_id,
			plan_job_id,
			// #837: optional per-environment target. When omitted the server actions fall back to
			// the project's default environment (unchanged back-compat). The CLI wire that sends
			// this is #843; here we only accept + thread it into the placement-aware dispatch.
			environment_id,
		} = body;
		// #5249: DESTROY only. Opt-in to destroying the environments placed on the target's Fabric
		// too, tenants first. STRICTLY `true` — a string "false" or a 1 is not a yes to a teardown.
		const cascade = body?.cascade === true;
		// PLAN only (#7455): plan a teardown instead of an apply. STRICTLY `true`, like `cascade`; on any
		// other job type it is refused below rather than ignored, so a caller never believes it asked
		// for something it did not get.
		const destroyPlan = body?.destroy_plan === true;
		// DEPLOY and DESTROY only: the approval this request presents. Absent (or null) is "none",
		// and the actions are then called exactly as before. Anything else that is not a UUID is
		// refused here rather than passed on as if no approval had been named.
		const approval = z.uuid().nullish().safeParse(body?.approval_id);
		if (!approval.success) {
			return NextResponse.json(
				{ error: "approval_id must be a UUID" },
				{ status: 400 },
			);
		}
		const approvalId = approval.data ?? undefined;

		if (!job_type) {
			return NextResponse.json(
				{ error: "job_type is required" },
				{ status: 400 },
			);
		}

		const jobType = parseJobType(job_type);
		if (!jobType) {
			return NextResponse.json(
				{
					error:
						"job_type must be one of: DEPLOY, DESTROY, PLAN, DESTROY_RUNNER",
				},
				{ status: 400 },
			);
		}

		if (destroyPlan && jobType !== "PLAN") {
			return NextResponse.json(
				{ error: "destroy_plan applies to PLAN jobs only" },
				{ status: 400 },
			);
		}

		if ((jobType === "DEPLOY" || jobType === "PLAN") && !configuration_id) {
			return NextResponse.json(
				{ error: "configuration_id is required for DEPLOY and PLAN jobs" },
				{ status: 400 },
			);
		}

		if (jobType === "DESTROY" && !configuration_id) {
			return NextResponse.json(
				{ error: "configuration_id is required for DESTROY jobs" },
				{ status: 400 },
			);
		}

		const db = getServiceDb();

		// EVERY verb resolves its scope here, ABOVE the DESTROY_RUNNER branch (#3874).
		// A SERVICE TOKEN'S ORG WINS OVER THE HEADER, and over the caller's default scope.
		//
		// This route provisions and tears down real cloud infrastructure — and it resolves its
		// own scope rather than going through `authorizeCli`. Without this, a token minted for
		// one org could drive a deploy in another whenever its creator belonged to both: not a
		// cross-tenant escalation, but a containment promise the product makes and would not
		// have kept.
		//
		// This used to sit BELOW the DESTROY_RUNNER branch, so that verb — which destroys a
		// runner — honoured neither `X-Alethia-Org` nor a service token's org pin, and the
		// comment above was true of three of the route's four verbs. Hoisting it is what makes
		// the promise cover the fourth.
		//
		// verifyCliToken already refuses a mismatched header before we get here; the fallback in
		// `scopedOrgOf` is what stops an ABSENT header resolving the creator's default org instead.
		//
		// WHAT THE CALLER IS, DERIVED ONCE (#4468). `credentialOf` returns the closed
		// `CliCredential` union with the pin carried by the arm that has one, so the three
		// decisions below — which org, which membership question, which runner arm — all read the
		// SAME value, and none of them re-infers the kind from whether a string is non-empty.
		// A payload that claims a pin it does not have has no arm and is refused here.
		const caller = credentialOf(payload);
		if (!caller) {
			return NextResponse.json(
				{ error: "Invalid token payload" },
				{ status: 401 },
			);
		}
		const scopedOrg = scopedOrgOf(caller, req);
		// Carries the credential kind, so the server actions below (reached through `runWithActor`)
		// never treat a service token's minter as the person asking (`personalIdentityAuthor`), and
		// can tell a device login from a person at the console (`actorCredentialOf`).
		// A service token's scopes and project list ride on the actor (`ceiledActor`), so the PDP
		// answers every verb below for the token, not for the full grants of the person who minted it.
		const ceiled = ceiledActor(
			actorWithCredential(
				await getActiveScope(userId, scopedOrg),
				actorCredentialOf(caller),
			),
			caller,
			payload,
		);
		// A request `alethia mcp` made for an agent tool call is held to the agent rows of the approvals
		// table (lib/approvals/policy.ts) on top of its credential's own. The mark only narrows; see
		// lib/agents/cli-agent.ts for why the request's own statement is enough for that.
		const actor =
			ceiled && readCliAgentMark(req.headers) ? { ...ceiled, onBehalfOfAgent: true } : ceiled;
		if (!actor) {
			return NextResponse.json({ error: "Forbidden" }, { status: 403 });
		}
		// WHICH QUESTION TO ASK DEPENDS ON WHAT THE CREDENTIAL IS (#4298).
		//
		// This route resolves its own scope rather than going through `authorizeCli`, so it
		// inherits none of that function's checks and has to pick the right one itself.
		//
		// A SERVICE TOKEN: the org is the token's own pin, and `actor` was resolved FROM it, so
		// asking `ensureCliOrgAccess` would compare the pin to itself and pass vacuously. The
		// check that has content is the minter's membership — the offboarding case, on the route
		// that provisions and tears down real infrastructure. Same reasoning as #4041 for the
		// provider routes, and it needs the DEFAULT scope, never `actor`.
		//
		// A SESSION: `scopedOrg` is user input (`--org`), and a human's memberships are what bound
		// it. `actor` is resolved from that input, so this keeps the pre-#4298 shape — the fast
		// path can fire, and it is sound only because `verifyCliToken` has already refused a
		// mismatched header for a token, which is the only caller that could forge one.
		//
		// A `switch` and not `if (pinnedOrg) … else if (headerOrg) …`: that else-arm was the wide
		// one, so a third credential kind would have quietly meant "this is a human" at three
		// sites at once — here, in `scopedOrgOf`, and at the runner arm below — on the route that
		// provisions and tears down real cloud infrastructure.
		//
		// TWO OF THE THREE NOW REFUSE TO COMPILE, and it is worth saying which and why, because
		// "we switched on a union" does not by itself buy it: a statement `switch` with no
		// `default` falls through in silence, exactly like the else-arm did. Each of these two
		// therefore ends in a `default` that assigns the leftover member to `never`. The third
		// site decides nothing any more — it forwards `caller.credential` to `personalRunnerArm`
		// instead of re-deriving the kind from the pin, so the answer is that function's switch.
		switch (caller.credential) {
			case "service_token": {
				const denied = await assertMintingProfileStillMember(
					await getActiveScope(userId),
					caller.pinnedOrg,
				);
				if (denied) return denied;
				break;
			}
			case "session": {
				if (scopedOrg) {
					// `org:view` is the gate here: may this human act in the named org at all.
					// Each verb then enforces its own permission on `actor`: PLAN/DEPLOY/DESTROY
					// inside the server action, DESTROY_RUNNER in its branch below.
					const denied = await ensureCliOrgAccess(
						actor,
						caller.credential,
						scopedOrg,
						"view",
						{ type: "org" },
					);
					if (denied) return denied;
				}
				break;
			}
			default: {
				const unhandled: never = caller;
				return unhandled;
			}
		}

		// THE SCOPE MUST LAND ON THE ORG THE REQUEST NAMED, for both credential kinds (#5484).
		// `getActiveScope` treats its org argument as a preference and falls back to another org on a
		// miss. A service token's pin and a `--org` header are not preferences, so a fallback is
		// refused here, never served. The case that reached this: a minter SUSPENDED in the pinned
		// org resolves to one of their other orgs, and every verb below would then authorize and
		// file its job there, where they hold full rights.
		if (scopedOrg !== undefined && actor.orgId !== scopedOrg) {
			return NextResponse.json({ error: "Forbidden" }, { status: 403 });
		}

		// THE IDEMPOTENCY CLAIM (lib/cli/idempotency.ts), taken here because this route resolves its own
		// caller instead of going through `authorizeCli`, which takes it there. The caller is known and
		// let into this org; nothing has been queued yet. A key already held becomes the answer, so a
		// retried PLAN, DEPLOY or DESTROY is queued once. A token is its own caller; a pinned payload
		// without its id (never one this code issues) is served as a request without a key.
		const serviceTokenId = payload?.service_token_id;
		const held =
			caller.credential === "service_token"
				? typeof serviceTokenId === "string" && serviceTokenId
					? await claimCliIdempotency({
							orgId: actor.orgId,
							userId,
							credential: "service_token",
							serviceTokenId,
						})
					: null
				: await claimCliIdempotency({ orgId: actor.orgId, userId, credential: "session" });
		if (held) return held;

		if (jobType === "DESTROY_RUNNER") {
			// The permission the console's `destroyRunner` action enforces, asked of the actor in the
			// org this job will be filed in (#5479). The `org:view` gate above admits every role, so
			// without this a viewer — or a service token one minted — could queue a runner teardown.
			const decision = await getPdp().can(actor, "destroy", { type: "runner" });
			if (!decision.allowed) {
				if (decision.reason === INSUFFICIENT_SCOPE || decision.reason === PROJECT_NOT_PERMITTED) {
					return insufficientScope(decision.reason);
				}
				return NextResponse.json({ error: "Forbidden" }, { status: 403 });
			}
			// THE CLIENT NAMES THE RUNNER AND NOTHING ELSE (#5481). This branch used to persist the
			// body's `config_snapshot`, `cloud_identity_id` and `plan_job_id` as sent. The snapshot's
			// `runner_id` keys the job's tofu state (lib/storage/tofu-state.ts), so a caller could
			// aim a teardown at a runner that was not theirs. Now `config_snapshot.runner_id` — the
			// one field the CLI sends — picks the runner, and the snapshot, the identity and the
			// executor checks are derived from that runner's row. A runner-lifecycle job has no
			// plan, so `plan_job_id` is never set; the body's other fields are ignored.
			const targetId = z
				.uuid()
				.safeParse(
					config_snapshot && typeof config_snapshot === "object"
						? Reflect.get(config_snapshot, "runner_id")
						: undefined,
				);
			if (!targetId.success) {
				return NextResponse.json(
					{ error: "config_snapshot.runner_id must name the runner to destroy (a UUID)" },
					{ status: 400 },
				);
			}
			const target = await loadDestroyTarget(
				db,
				targetId.data,
				actor.orgId,
				personalRunnerArm(actor, caller.credential),
			);
			// Not found, managed, and another org's all answer the same 404.
			if (!target) {
				return NextResponse.json(
					{ error: "Runner not found or unauthorized" },
					{ status: 404 },
				);
			}
			// The runner's identity must be one this caller may use (#5479, #5481): an `org` identity
			// of this org, or a session's own `personal` one. The claim route sends the job's identity
			// to the runner, so another org's — or another member's personal one — must not ride here.
			if (target.cloud_identity_id) {
				const [identity] = await db
					.select({ id: cloudIdentities.id })
					.from(cloudIdentities)
					.where(
						actorIdentityWhere(
							target.cloud_identity_id,
							actor.orgId,
							personalIdentityAuthor(actor),
						),
					)
					.limit(1);
				if (!identity) {
					return NextResponse.json(
						{ error: "Cloud identity not found or unauthorized" },
						{ status: 404 },
					);
				}
			}
			if (assigned_runner_id) {
				try {
					// THE LEGACY PERSONAL-ORG EXECUTOR ARM (#5481). A caller's personal-org runner may
					// execute this teardown only when the runner being destroyed is ALSO in that
					// personal org — the pre-#3874 shape the arm exists for. Destroying a runner of the
					// active org on a personal executor would put that org's job, and the identity the
					// claim route sends with it, on a machine outside the org. Never for a service
					// token (#4298): `personalRunnerArm` returns undefined there.
					await assertRunnerInOrg(
						db,
						assigned_runner_id,
						actor.orgId,
						target.legacyPersonal
							? personalRunnerArm(actor, caller.credential)
							: undefined,
					);
				} catch (e: unknown) {
					if (e instanceof ForbiddenError) {
						return NextResponse.json(
							{ error: "Runner not found or unauthorized" },
							{ status: 404 },
						);
					}
					throw e;
				}
			}

			// The console's own action builds the job from the runner row: the descriptor snapshot,
			// the runner's identity, no plan, the active org's stamp, the quota check, and the refusal
			// of a second in-flight lifecycle job on the same runner.
			let queued: { jobId: string };
			try {
				queued = await runWithActor(actor, () =>
					destroyRunner(targetId.data, assigned_runner_id || null),
				);
			} catch (e: unknown) {
				if (e instanceof ForbiddenError) {
					return NextResponse.json(
						{ error: "Runner not found or unauthorized" },
						{ status: 404 },
					);
				}
				throw e;
			}
			const [job] = await db
				.select()
				.from(jobs)
				.where(eq(jobs.id, queued.jobId))
				.limit(1);
			if (!job) {
				return NextResponse.json(
					{ error: "Job not found after queue" },
					{ status: 500 },
				);
			}
			return cliJson(cliJobResponse, { job: redactJobRow(job) }, { status: 201 });
		}

		// PLAN / DEPLOY / DESTROY: run the console's own server actions under the CLI
		// caller's actor (resolved above). The actions authorize via the PDP, freeze the nested
		// buildConfigSnapshot, insert the job, flip the env status, audit, and notify
		// the scaler — identical to a console-queued job.
		let jobId: string;
		let cascadeJobs: Array<{ job_id: string; environment_id: string; name: string }> | undefined;
		try {
			const result = await runWithActor(actor, async () => {
				switch (jobType) {
					case "PLAN":
						return destroyPlan
							? planProject(
									configuration_id,
									assigned_runner_id || null,
									environment_id || null,
									null,
									{ destroy: true },
								)
							: planProject(
									configuration_id,
									assigned_runner_id || null,
									environment_id || null,
								);
					case "DEPLOY":
						// The approval id is the SIXTH argument; the fifth is the approval card's
						// idempotency key, which a CLI call never has.
						return approvalId === undefined
							? provisionProject(
									configuration_id,
									plan_job_id || undefined,
									assigned_runner_id || null,
									environment_id || null,
								)
							: provisionProject(
									configuration_id,
									plan_job_id || undefined,
									assigned_runner_id || null,
									environment_id || null,
									null,
									approvalId,
								);
					case "DESTROY": {
						// Same authz as any DESTROY: destroyProject authorizes `destroy` on the project,
						// and every tenant a cascade queues is an environment OF that project.
						const queued = await destroyProject(
							configuration_id,
							environment_id || null,
							assigned_runner_id || null,
							approvalId === undefined ? { cascade } : { cascade, approvalId },
						);
						// Report the whole tree only when it IS a tree; a plain destroy keeps the
						// pre-#5249 response byte-for-byte.
						if (queued.jobs.length > 1) {
							cascadeJobs = queued.jobs.map((j) => ({
								job_id: j.jobId,
								environment_id: j.environmentId,
								name: j.name,
							}));
						}
						return queued;
					}
				}
			});
			jobId = result.jobId;
		} catch (e: unknown) {
			// The token's scopes or project list do not cover this verb on this project: a 403 that
			// names the reason, so a pipeline can tell "this token cannot" from "this person cannot".
			if (e instanceof ForbiddenError && isCeilingRefusal(e)) {
				return insufficientScope(e.reason);
			}
			// The PDP denies both "not yours" and "does not exist" — keep the CLI's
			// historical 404 contract for that case.
			if (e instanceof ForbiddenError) {
				return NextResponse.json(
					{ error: "Configuration not found or unauthorized" },
					{ status: 404 },
				);
			}
			// The env already has a job in flight (or is otherwise not in a from-state this verb
			// accepts). That is a CONFLICT with the resource's current state, not a server fault —
			// the same request succeeds once the in-flight job settles. It was a 500 until #5090,
			// which told the CLI user the console had broken when it had correctly refused.
			// The body names the refused verb and the job in flight (#9419), so a client can tell which.
			if (e instanceof EnvStateConflictError) {
				const conflictEnvId =
					e.environmentId ?? (typeof environment_id === "string" && environment_id ? environment_id : null);
				const inFlight =
					conflictEnvId && typeof configuration_id === "string"
						? await inFlightJobOn(db, {
								orgId: actor.orgId,
								projectId: configuration_id,
								environmentId: conflictEnvId,
							})
						: null;
				return NextResponse.json(envStateConflictBody(e, jobType, conflictEnvId, inFlight), {
					status: 409,
				});
			}
			// The apply or destroy was not authorized for this caller (lib/approvals/types.ts): a CLI
			// login or service token presented no approval, or one that does not cover this job. A
			// refusal, with the reason as a `code` a client can branch on.
			if (e instanceof ApplyAuthorizationError) {
				return NextResponse.json(
					{ error: e.message, code: e.code },
					{ status: 403 },
				);
			}
			// A DEPLOY applies a current reviewed plan of its environment (decision M23). No plan, a
			// plan of another environment, an out-of-date plan or one with no digest is a conflict
			// with the environment's current state; the message says to plan again, and `code` names
			// which (lib/approvals/plan-binding.ts).
			if (e instanceof PlanBindingError) {
				return NextResponse.json(
					{ error: e.code === "plan_required" ? CLI_PLAN_REQUIRED : e.message, code: e.code },
					{ status: 409 },
				);
			}
			// A PLAN or DEPLOY of a project whose cloud this deployment does not offer (#6964). A
			// conflict with the deployment's offered set, not a server fault: the project can still be
			// read, checked for drift and destroyed, and an operator can offer the cloud again. `code`
			// lets a client tell it apart from the other conflicts.
			if (e instanceof CloudNotOfferedError) {
				return NextResponse.json(
					{ error: e.message, code: "cloud_not_offered" },
					{ status: 409 },
				);
			}
			// #5249: a dedicated environment whose Fabric still hosts live tenants, destroyed without
			// cascade. A conflict with the resource's current state, like the one above — and the body
			// names the tenants so a client can render them without parsing the message.
			if (e instanceof FabricHasLiveTenantsError) {
				return NextResponse.json(
					{
						error: e.message,
						tenants: e.tenants.map((t) => ({
							environment_id: t.id,
							name: t.name,
							placement_mode: t.placement_mode,
							status: t.status,
						})),
					},
					{ status: 409 },
				);
			}
			throw e;
		}

		// The plan→apply drift guard is stamped by the actions at insert: a PLAN carries its
		// `configuration_hash`, a DEPLOY carries its own plus the plan's digest, and the runner
		// compares both before applying (lib/approvals/plan-binding.ts).
		const [job] = await db
			.select()
			.from(jobs)
			.where(eq(jobs.id, jobId))
			.limit(1);
		if (!job) {
			return NextResponse.json(
				{ error: "Job not found after queue" },
				{ status: 500 },
			);
		}

		// Ops alert (free): a teardown was requested. org_id is trigger-populated on insert.
		if (jobType === "DESTROY" && job.org_id) {
			emitAlertEventSafe(job.org_id, "system.job.destroy_requested", {
				title: "Destroy requested",
				...(cascadeJobs
					? {
							summary: `Cascade destroy of ${cascadeJobs.length} environments: ${cascadeJobs.map((j) => j.name).join(", ")}`,
						}
					: {}),
				severity: "warning",
				job_id: job.id,
				job_type: "DESTROY",
				project_id: configuration_id,
			});
		}

		return cliJson(
			cliJobResponse,
			cascadeJobs
				? { job: redactJobRow(job), cascade_jobs: cascadeJobs }
				: { job: redactJobRow(job) },
			{ status: 201 },
		);
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Queues a job (see {@link queueJob}), with `Idempotency-Key` honoured (lib/cli/idempotency.ts). */
export const POST = withCliIdempotency(queueJob);

/** The collection name a `/api/jobs` cursor is bound to. See {@link CursorScope}. */
const JOBS_LIST = "jobs";

/** `?mine=` spellings that mean yes. A bare `?mine` arrives as the empty string. */
const MINE_TRUE = new Set(["", "true", "1"]);
/** `?mine=` spellings that mean no. Anything outside either set is a 400, never a silent no. */
const MINE_FALSE = new Set(["false", "0"]);

/**
 * Parses `?mine=`.
 *
 * NEITHER SET HAS A FALL-THROUGH. `?mine=yes` is a caller who believes they asked for their own
 * jobs; answering it with the whole org's is a wrong answer that looks like a right one, and the
 * flag exists precisely to make that distinction visible. So an unrecognised spelling is refused
 * rather than coerced, and the empty string — what `?mine` with no value produces — is the bare
 * flag, which is what a shell user types.
 */
function parseMine(
	raw: string | null,
): { ok: true; mine: boolean } | { ok: false } {
	if (raw === null) return { ok: true, mine: false };
	const v = raw.trim().toLowerCase();
	if (MINE_TRUE.has(v)) return { ok: true, mine: true };
	if (MINE_FALSE.has(v)) return { ok: true, mine: false };
	return { ok: false };
}

/** Parses the legacy `?offset=`: a non-negative integer, or absent. */
function parseOffset(
	raw: string | null,
): { ok: true; offset: number } | { ok: false } {
	if (raw === null || raw === "") return { ok: true, offset: 0 };
	if (!/^\d+$/.test(raw)) return { ok: false };
	const n = Number(raw);
	return Number.isSafeInteger(n) ? { ok: true, offset: n } : { ok: false };
}

function badRequest(error: string): NextResponse {
	return NextResponse.json({ error }, { status: 400 });
}

/**
 * Lists every job the caller can see — their org's and their own — cursor-paged, with the project
 * and runner names joined.
 *
 * THE SCOPE IS ONE COLUMN: `org_id in (<caller's org>, <caller's personal org>)` (#3672). This
 * route used to filter on `jobs.user_id = <caller>`, so `alethia jobs list` and the console's jobs
 * page — `getJobsPage`, which reads through RLS — answered the same question differently: a
 * teammate's deploy of the org's own project was invisible from the terminal and plainly listed in
 * the browser. One product, two surfaces, two answers.
 *
 * THE FIRST FIX FOR THAT WAS A DISJUNCTION, AND IT WAS A CROSS-TENANT LEAK. It wrote out the
 * `owner_all` RLS policy (programmables.sql:885-889) verbatim — `org_id = <caller's org> OR
 * user_id = <caller>` — on the reasoning that quoting the policy the console reads through is the
 * only way to get the policy's answer while the service role bypasses RLS.
 *
 * The flaw is that the two are not evaluated against the same subject. RLS sets
 * `app.current_owner` from the SESSION's human. Here, for a service token, `actor.userId` is the
 * person who MINTED the credential — `authorizeCli` builds `getActiveScope(mintingUserId,
 * pinnedOrg)` — and that person may belong to many orgs. So the second arm, unbounded by org,
 * returned their jobs from every one of them: a consultant in two client orgs mints a token for
 * client A's CI and A's pipeline lists client B's job names and `config_snapshot`s. The pin is
 * re-checked on every request in `lib/authz/guard.ts` precisely to stop a token acting outside its
 * tenant, and this walked past it. A policy quoted out of its enforcement context is not the same
 * statement.
 *
 * The org list is the same row set the owner arm was actually FOR (see below) and expressible on
 * `org_id` alone, which keeps the tenancy boundary one column wide — there is no second arm for a
 * caller's identity to widen it through. It also lets the keyset walk use `idx_jobs_org_cursor`:
 * an `OR` across two columns plans an unordered BitmapOr, so every page would re-sort.
 *
 * THE OWNER ARM IS NOT DECORATION, AND THE REASON IS A DATA DEFECT. `jobs.org_id` is stamped on
 * insert by `jobs_set_org_id` → `set_org_id_from_project` (programmables.sql:827-841): parent
 * project's org, else the `app.current_org` GUC, else `NEW.user_id`. Two shipped enqueue paths
 * reached that last fallback — the `DESTROY_RUNNER` branch of this file's POST, and
 * `/api/cli/runners/deploy` — because both insert a project-less job on `getServiceDb()`, which
 * sets no GUC. Those rows carry `org_id = <userId>`, the caller's PERSONAL org, so for a member
 * of a Teams org an `org_id`-only WHERE clause hides the caller's OWN runner jobs, and `?mine=`
 * could not recover them while it was ANDed onto that clause.
 *
 * That personal-org stamp is a defect at the ENQUEUE SITES, not a paging one, and #3874 has since
 * fixed it there (#3942): both inserts now stamp `org_id` EXPLICITLY. IT STAMPS FORWARD ONLY —
 * that change ships no backfill — so every job those two paths enqueued before it still carries
 * `org_id = <userId>`. Naming that id as a second ORG in the list is what keeps that history
 * listed, and it stays correct after those rows stop existing: the caller's personal org is a real
 * org they are the sole member of, so listing it is not a widening.
 *
 * THAT SENTENCE IS TRUE OF A SESSION AND FALSE OF A SERVICE TOKEN (#4154), and the list is split
 * on exactly that. For a token `actor.userId` is the MINTER, so "the caller's personal org" is a
 * tenant the token was never pinned to; a token lists `org_id = <pin>` and nothing else, while a
 * session keeps the two-element list. `authorizeCli` reports which it verified as `credential`.
 *
 * `?mine=true` NARROWS THE ORG SCOPE, IT DOES NOT REPLACE IT — `user_id = <the session's human>
 * AND org_id in (...)`, "my jobs in this org" and not "my jobs anywhere". Replacing the scope with
 * `user_id` alone is the same leak as the old default arm reached through the flag instead.
 *
 * IT IS A SESSION'S FLAG. `jobs` has no token-id column, so "this token's jobs" is not expressible;
 * under a service token the same predicate binds `user_id` to the MINTER, which answers a question
 * nobody asked — the minter's own interactive jobs, plus every other token they minted for this
 * org. That is bounded inside the pin, so it is not a tenancy leak, but it is a wrong answer, and
 * a wrong answer returned confidently is what this route is being fixed for. It is refused with a
 * 400 naming the reason rather than silently ignored: a dropped filter reads as a filter that
 * worked.
 *
 * The earlier worry — that ANDing the org back on drops the personal-org rows — was about
 * `org_id = <caller's org>` alone. It does not apply to a SESSION's list: a personal org's id IS
 * the caller's user id, so those rows are inside the scope rather than excluded by it. That is
 * what makes the AND free. Being a
 * scope predicate rather than a post-filter, it moves `total` and `page.total` with the rows; a
 * count taken from a different set of predicates than the rows is the defect the console's filter
 * standard exists to prevent.
 *
 * `jobs.org_id` is declared nullable and holds pre-trigger history that the migrations backfill
 * rather than the schema forbid, which is a second reason this is a WHERE clause and not an
 * assumption that every row has one.
 *
 * `X-Alethia-Org` NOW APPLIES HERE. The GET resolved the caller's default scope and consulted no
 * policy at all; it goes through `authorizeCli` like every sibling CLI job route, so the header
 * (the `--org` flag), the service-token org pin that refuses a conflicting header, and the
 * `view job` decision all reach this list. That is strictly more checking than before, not less.
 *
 * PAGING: CURSOR, WITH `?offset=` STILL HONOURED. `page` is the shared vocabulary
 * (`lib/cli/paging.ts`) and `?cursor=` is the mechanism the CLI's paginated table is being built
 * onto (#3667). Until that lands, `apps/cli/cmd/jobs_table.go:40` still walks this endpoint by
 * offset, and an offset the server quietly ignored would page the same rows forever — so the
 * legacy parameter keeps working and is simply one more clause on the same query. The two cannot
 * be combined: "skip 20 rows after this position" is a question no caller means to ask, and
 * answering it would hide whichever of the two the caller thought was in effect.
 *
 * TWO NUMBERS MOVED WITH THE CONVERSION, both widening and both echoed back in `page.limit`:
 * `?limit=` now defaults to 50 rather than 20 and clamps at 200 rather than 100, because those
 * are the vocabulary's shared bounds and a second set here would be a second contract. Every
 * shipped caller sends an explicit limit, so the default is reachable only by a hand-written
 * request. What a caller must NOT do is compute a page count from `total` without reading
 * `page.mode`: an exact `count(*)` per page was the full scan the cap exists to remove, so past
 * DEFAULT_COUNT_CAP rows `total` is a floor and an offset pager built on it stops at the cap.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "job" });
	if ("error" in auth) return auth.error;
	const { actor, orgScope } = auth;

	const { searchParams } = new URL(req.url);

	const mine = parseMine(searchParams.get("mine"));
	if (!mine.ok) return badRequest("mine must be true or false");
	// The same spellings as `mine`: a bare `?attention` means yes.
	const attention = parseMine(searchParams.get("attention"));
	if (!attention.ok) return badRequest("attention must be true or false");
	// `jobs` has no token-id column, so `?mine=true` under a service token would bind `user_id` to
	// the MINTER: the minter's own interactive jobs plus every other token they minted for this
	// org. Bounded inside the pin, so not a leak — and still a wrong answer, which is what this
	// route is being fixed for. Refused rather than ignored: a filter that is silently dropped
	// reads as a filter that worked.
	if (mine.mine && auth.credential === "service_token") {
		return badRequest(
			"mine is not available to a service token: a job records the person who started it, not the credential, so mine would select the token's minter rather than the token",
		);
	}

	const legacyOffset = parseOffset(searchParams.get("offset"));
	if (!legacyOffset.ok)
		return badRequest("offset must be a non-negative integer");

	const cursorScope: CursorScope = { orgId: actor.orgId, list: JOBS_LIST };
	const parsed = parsePageOpts(searchParams, cursorScope);
	if (!parsed.ok) return badRequest(parsed.error);
	const opts = parsed.opts;

	if (opts.after !== null && legacyOffset.offset > 0) {
		return badRequest("cursor and offset cannot be combined; use cursor");
	}

	if (attention.mine && (opts.after !== null || legacyOffset.offset > 0)) {
		return badRequest("attention is one bounded group, not a paged list: it cannot be combined with cursor or offset");
	}

	const status = searchParams.get("status");
	// "drift" is not a column value: a drift check that found drift is a SUCCESS that ran. It is the
	// page's own derived status (JOB_DRIFT_STATUS), matched by the page's own predicate.
	const statusPredicate: SQL | undefined = !status
		? undefined
		: status.trim().toLowerCase() === JOB_DRIFT_STATUS
			? driftFound
			: sql`${jobs.status}::text = ${status}`;
	const db = getServiceDb();

	// THE TENANCY BOUNDARY. These routes read through getServiceDb(), whose role bypasses RLS, so
	// this predicate is the whole of it — and it is also what a cursor is fingerprinted against, so
	// a cursor minted in another org is refused above rather than answered here.
	//
	// IT IS NOT THE `owner_all` RLS POLICY WRITTEN OUT IN DRIZZLE, and the first cut of this route
	// said it was. That policy (programmables.sql:885-889) is
	// `user_id = app.current_owner OR org_id = app.current_org`, and copying it here looked like
	// the careful choice — the console reads this table THROUGH it, so a narrower predicate should
	// make the terminal and the browser disagree, which is the defect #3672 closed.
	//
	// The copy is unsound because the two are not evaluated against the same actor. RLS runs with
	// `app.current_owner` set to the SESSION's human. This route runs through `getServiceDb()` with
	// no RLS at all, and for a service token `actor.userId` is the person who MINTED it, not the
	// caller. Same shape, different subject: the policy scopes a human to themselves, the copy
	// scoped a machine credential to somebody's entire cross-org history. A policy quoted out of
	// its enforcement context is not the same statement.
	//
	// `?mine=true` NARROWS the org scope rather than replacing it, for the same reason: it means
	// "my jobs in this org", not "my jobs anywhere". See the GET doc above.
	//
	// The two `eq()` fragments are embedded in the template rather than written out as
	// `${jobs.org_id} = ${actor.orgId}` so each parameter still binds through the column's own
	// drizzle type mapper — a raw interpolation would hand postgres-js a bare string for a `uuid`
	// column. A `sql` template is used at all because `and()` is typed `SQL | undefined` and this
	// tuple's first element may not be optional; narrowing it would need an `as`, which is banned.
	// EVERY ARM IS BOUNDED BY ORG. The first cut was
	// `(org_id = actor.orgId or user_id = actor.userId)`, quoting the `owner_all` RLS policy
	// verbatim — and that is a cross-tenant leak here, because this route reads through
	// `getServiceDb()` with NO RLS, so this predicate is the only boundary and it is evaluated
	// against a different actor than the policy is.
	//
	// `actor.userId` IS THE MINTING HUMAN for a service token: `authorizeCli` builds
	// `getActiveScope(userId, serviceOrg)`, so `orgId` is the pin and `userId` is the person who
	// created the credential. An unbounded owner arm therefore returns that person's jobs from
	// EVERY org they belong to — project names and `config_snapshot` included — through a token
	// pinned to one. A consultant in two client orgs mints a token for client A's CI and A's
	// pipeline lists client B's jobs. The pin is re-checked on every request two files over
	// precisely to stop a token acting outside its tenant; this walked past it.
	//
	// `org_id IN (...)` is the same row set the owner arm was actually FOR. #3942 stamps
	// `org_id` forward with no backfill, so pre-#3942 runner jobs still carry `org_id = user_id` —
	// the caller's personal org, whose id IS their user id. That is the recovery this needs, and it
	// is expressible on `org_id` alone, which keeps the tenancy boundary one column wide.
	//
	// WHICH VALUES ARE IN THE LIST IS THE GUARD'S ANSWER, NOT THIS ROUTE'S (#4154). `authorizeCli`
	// returns `orgScope` — `[pin]` for a service token, `[org, userId]` for a session — because the
	// second element means two different things and the derivation is the whole defect. For a
	// session, `actor.userId` is the caller and their personal org is a tenant they are the sole
	// member of, so listing it widens nothing. For a service token it is the person who MINTED the
	// credential, naming a tenant the token was never pinned to: an org-T CI token listed the
	// minter's personal-org runner jobs. Moving the boundary onto `org_id` alone closed the owner
	// arm, but the problem was never the predicate's SHAPE.
	//
	// Deriving it here would have written `credential === "service_token" ? narrow : wide`, whose
	// ELSE arm is the wide one — the exact fall-through the closed `CliCredential` union exists to
	// prevent, since a third kind would type-check straight into it. Four routes need this same
	// list; `orgScope` is one derivation instead of four ternaries.
	//
	// The session arm stays two-wide rather than being narrowed too, because `alethia jobs list` is
	// shipped and walks it: for a member of a Teams org those personal-org rows are the pre-#3942
	// runner-lifecycle jobs an `org_id = <team>` filter hid.
	//
	// ONE COST OF THE TOKEN ARM, STATED RATHER THAN LEFT TO BE FOUND. Service tokens shipped
	// 2026-08-26 (#2786) and explicit `org_id` stamping landed 2026-09-02 (#3942, no backfill), so
	// jobs a token enqueued in that window carry `org_id = <minter>` and it can no longer list its
	// OWN history. The bound is that this only makes the surface consistent: the by-id routes were
	// already `org_id = actor.orgId`, so those rows were already unreadable and uncancellable for a
	// token. Nothing that was usable stopped being usable.
	//
	// Either way the walk still uses `idx_jobs_org_cursor`: a disjunction across two columns plans a
	// BitmapOr, which is unordered, so every page re-sorts. An `IN` (or `=`) on the leading index
	// column does not.
	const scoped: SQL = inArray(jobs.org_id, [...orgScope]);
	const visible: SQL = mine.mine
		? sql`(${eq(jobs.user_id, actor.userId)} and ${scoped})`
		: scoped;

	// Job visibility follows project visibility (lib/jobs/visibility.ts), exactly as the console's
	// jobs list: a job of a project the caller may not view is not listed, nor counted.
	const visibleTo = await jobVisibleTo(actor);

	if (attention.mine) {
		// The page's "Needs attention" group, by the page's own rule (lib/jobs/attention.ts): a waiting
		// approval, an unanswered failure, a stuck queue, a drift finding nobody answered. Bounded by
		// ATTENTION_CANDIDATE_CAP, so it is one list with no cursor.
		const group = await db.transaction((tx) =>
			queryJobsAttention(tx, { visible: and(visible, visibleTo) }, status ? { statuses: [status.trim().toLowerCase() === JOB_DRIFT_STATUS ? JOB_DRIFT_STATUS : status.trim().toUpperCase()] } : {}),
		);
		const attentionJobs = group.map(({ row, attention: a }) => ({ ...row, attention: a.kind }));
		const served = Math.max(attentionJobs.length, 1);
		return cliJson(cliJobsPageResponse, {
			jobs: attentionJobs,
			total: attentionJobs.length,
			limit: served,
			offset: 0,
			page: { mode: "exact", limit: served, total: attentionJobs.length, next_cursor: null },
		});
	}

	const scope: [SQL, ...(SQL | undefined)[]] = [visible, visibleTo, statusPredicate];

	const { items, page } = await paginate({
		db,
		table: jobs,
		createdAt: jobs.created_at,
		id: jobs.id,
		scope,
		cursor: cursorScope,
		opts,
		rows: (query) =>
			db
				.select({
					job: jobs,
					// The ordering key as Postgres renders it — six fractional digits. Reading
					// `jobs.created_at` here would hand back a millisecond-precision JS Date and the
					// cursor built from it would silently skip every row in the truncated gap.
					cursor_key: cursorKey(jobs.created_at),
					project_name: projects.project_name,
					runner_name: runners.name,
				})
				.from(jobs)
				.leftJoin(projects, eq(jobs.project_id, projects.id))
				.leftJoin(runners, eq(jobs.runner_id, runners.id))
				.where(query.where)
				.orderBy(...query.orderBy)
				.limit(query.limit)
				.offset(legacyOffset.offset),
		positionOf: (r) => ({ createdAt: r.cursor_key, id: r.job.id }),
	});

	const result = items.map((r) => ({
		...redactJobRow(r.job),
		project_name: r.project_name ?? null,
		runner_name: r.runner_name ?? null,
	}));

	// `total`/`limit`/`offset` are the pre-cursor wire, kept so the shipped CLI's offset pager
	// keeps working. `total` IS `page.total` and `limit` IS `page.limit` — echoed, never counted
	// or clamped a second time, because two fields that must agree are two fields that can
	// disagree.
	return cliJson(cliJobsPageResponse, {
		jobs: result,
		total: page.total,
		limit: page.limit,
		offset: legacyOffset.offset,
		page,
	});
}
