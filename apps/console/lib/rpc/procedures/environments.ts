// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE ENVIRONMENTS DOMAIN'S READS (ADR 0005 D1, #6120). Everything the project's Environments page
// reads lives here as a plain server function, served over GET by the procedures at the bottom and
// prefetched in-process by the page (`app/(private)/[org]/[project]/environments/page.tsx`), so the
// page's first paint carries its data and the client fetches nothing on mount.
//
// The bodies MOVED here from the `"use server"` modules that used to serve them as actions:
//   · readPromotionsPage      ← app/server/actions/promotions.ts listPromotions (a keyset page
//                               since LST-3 #7485, through lib/queries/promotions.ts)
//   · readPromotionDetail     ← app/server/actions/promotions.ts getPromotionDetail
//   · readPromotionPreview    ← app/server/actions/promotions.ts previewPromotion
//   · readProtectionSummaries ← app/server/actions/protection.ts listProtectionRules
//   · readProtectionRules     ← app/server/actions/protection.ts getProtectionRules
// Two reads are served without moving, called IN-PROCESS (a plain function call, not a
// server-action POST): the consistency matrix (`getEnvConsistency`, app/server/actions/projects.ts)
// and the reconcile badges (`getEnvReconcileStates`, app/server/actions/reconcile.ts). Neither selects
// the environment list for itself any more (#7895): each reads it through `projectEnvironmentsFor`,
// this module's canonical read (`selectProjectEnvironments`), so in a render they share the select
// the overview made instead of each issuing their own.
//
// ONE CANONICAL ENVIRONMENTS READ (#7877, #7895). A `[project]/environments` render used to read the
// project's environment list six times — the topbar switcher's seed (`workspace.environments`), the
// panels' `environments.overview`, the consistency matrix and the reconcile badges inside it, and the
// table's `environments.page` once per distinct key — and to resolve the slug against the org once
// per procedure. Both are now memoised PER REQUEST with React `cache()`, module-private (see
// `selectProjectEnvironments` and `lookupProjectInOrg`):
//   · the base list is ONE select, shared by the switcher's read (`readEnvironmentsForSlug`, the
//     body of `workspace.environments`), the overview, the matrix and the badges it reads
//     in-process, and every table page in the render;
//   · the org-bound slug lookup is ONE select, shared by the overview, the table and the history.
// On the client the switcher's `workspace.environments` entry is the canonical one: the `[project]`
// layout seeds it, the switcher and the Elench scope chip read it, and the Environments page derives
// WHICH environments exist — and their names, stages and default — from it
// (components/environments/environments-view.tsx), joining each to the overview's facts by id. The
// overview therefore carries no names or stages of its own (#7895).
// Outside a React render (a GET from the browser, a server action) `cache()` memoises nothing and
// each read runs its own queries, exactly as before.
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`),
// never the session's org. Every read here is addressed by a project (a slug or an id) or a
// promotion id, and binds it to the actor's organization BEFORE the PDP is asked about it
// (`lib/promotions/org-binding.ts`): an org-wide grant answers `view` for any project id, so the
// PDP alone would answer for a project this org does not own. Another organization's id is a typed
// NOT_FOUND, exactly like an id that does not exist.

import { liveDeployedHashSql } from "@/lib/db/env-status";
import { and, desc, eq, inArray } from "drizzle-orm";
import { cache } from "react";
import { z } from "zod";
import { type EnvConsistency, getEnvConsistency, getProjectAsFormData } from "@/app/server/actions/projects";
import type { ProtectionSummary } from "@/app/server/actions/protection";
import { type EnvReconcileState, getEnvReconcileStates } from "@/app/server/actions/reconcile";
import { resolveProjectId, type SwitcherEnv } from "@/app/server/actions/resolve";
import { ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { getPdp } from "@/lib/authz";
import { authorizeRead, currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import {
	environmentPromotions,
	environmentProtectionRules,
	projectEnvironments,
	projects,
	promotionApprovals,
	user,
} from "@/lib/db/schema";
import {
	type ByoAdmissionCardState,
	readByoAdmissionCardStates,
} from "@/lib/environments/byo-admission-state";
import { readGitopsDeployStatus } from "@/lib/gitops/deploy-status";
import {
	type EnvironmentsPage,
	type EnvironmentsQuery,
	queryEnvironmentsPage,
} from "@/lib/queries/environments";
import { KEYSET_DEFAULT_LIMIT, type KeysetPageRequest, keysetPageInput } from "@/lib/queries/keyset";
import { type PromotionsPage, queryPromotionsPage } from "@/lib/queries/promotions";
import { diffDesigns } from "@/lib/promotions/diff";
import { IN_FLIGHT, type PromotionRow, type ProtectionRow } from "@/lib/promotions/lifecycle";
import { assertProjectInActorOrg, promotionInActorOrg } from "@/lib/promotions/org-binding";
import { classifyProjectResolveFailure } from "@/lib/projects/resolve-project-or-404";
import { query } from "@/lib/rpc/base";
import type { ByoAdmissionNamespaceReport, GateResult, PromotionDiff } from "@/types/jsonb.types";

/**
 * What the overview knows about one environment that the canonical list (`workspace.environments`)
 * does not carry: the facts the panels show. Keyed by environment id in
 * {@link EnvironmentsOverview.facts}; `updated_at` is an ISO string.
 */
export interface EnvFacts {
	/** The environment's provisioning lifecycle (`project_environments.status`). */
	status: string;
	updated_at: string;
	/** When a RELEASED environment was released (ISO), else null (#6927). */
	released_at: string | null;
	/** The BYO admission setting (#6541): every BYO namespace of this environment in `enforce`. */
	byo_admission_enforce: boolean;
	/** The environment has an enabled BYO chart, so the setting means something. */
	byo_admission_has_charts: boolean;
	/** The setting differs from what the latest deploy carried: the next new deploy applies it. */
	byo_admission_pending: boolean;
	/** Where it runs: on a cluster of its own, or in a namespace (or vcluster) on a shared one. */
	placement_mode: "dedicated" | "namespace" | "vcluster";
	/** For a shared placement, the environment that owns the cluster it shares; else null. */
	placement_host: string | null;
}

/**
 * One environment row as the page shows it: the canonical list's identity (id, name, stage,
 * default) joined to the overview's {@link EnvFacts} for it (components/environments/environments-view.tsx).
 */
export interface EnvRow extends EnvFacts {
	id: string;
	name: string;
	stage: string;
	is_default: boolean;
}

/** A promotion row projected for the client — one row of the promotions history's page. */
export type { PromotionHistoryRow as PromotionRowView } from "@/lib/queries/promotions";

/** One approval slot, enriched with the approver's display name for the UI. */
export interface PromotionApprovalSlot {
	id: string;
	status: "pending" | "approved" | "rejected";
	/** Approver display name; null while the slot is still pending. */
	name: string | null;
	initials: string | null;
	requiredRole: string | null;
	comment: string | null;
	decidedAt: string | null;
}

/** A promotion hydrated for the active-promotion panel + detail overlay. */
export interface PromotionDetail {
	id: string;
	status: string;
	sourceName: string;
	targetName: string;
	/** Per-gate results from the stored evaluation ([] until the plan has run). */
	gates: GateResult[];
	overall: string | null;
	approvals: PromotionApprovalSlot[];
	approved: number;
	required: number;
	diff: PromotionDiff | null;
	initiator: string | null;
	createdAt: string;
}

/** Everything the Environments page paints, in one read. */
export interface EnvironmentsOverview {
	projectId: string;
	/**
	 * Whether the viewer may change this project's environments (`project:edit` — the question
	 * create, duplicate, delete, auto-heal, BYO admission and the protection rules each ask). A
	 * DISPLAY decision: every write re-checks.
	 */
	canManage: boolean;
	/** Whether the viewer may promote, approve, reject or cancel (`project:deploy`). */
	canPromote: boolean;
	/**
	 * Whether the viewer is read-only because the org's gifted plan ended (#8089), so a refusal above
	 * says "Read-only on Hobby" rather than the role text (`manageReason`).
	 */
	readOnly?: boolean;
	/** The facts the panels show (status, BYO admission) about EVERY environment of the project,
	 *  whatever the filter bar selects, keyed by environment id. No names, stages or default: WHICH
	 *  environments the page lists, and what they are called, come from the canonical
	 *  `workspace.environments` entry the switcher shares (#7877, #7895), joined to these by id; the
	 *  TABLE's rows are a separate keyset read (`environments.page`), joined the same way. */
	facts: Record<string, EnvFacts>;
	consistency: EnvConsistency;
	reconcile: EnvReconcileState[];
	/** The in-flight promotion, hydrated (gates + approval slots + diff); null when none. */
	activePromotion: PromotionDetail | null;
	/** Each environment's protection-rule summary, keyed by environment id (unset → absent). */
	protectionByEnv: Record<string, ProtectionSummary>;
}

/** One environment's protection rules, or `rules: null` when none are set (fully permissive). */
export interface ProtectionRulesRead {
	environmentId: string;
	rules: ProtectionRow | null;
}

/** The promotable diff from one environment onto another, naming both. */
export interface PromotionPreview {
	sourceId: string;
	targetId: string;
	diff: PromotionDiff;
}

// ── Project addressing ────────────────────────────────────────────────────────────────────────

/**
 * The id of the project `slug` names in organization `orgId`, or `null` when it names none there.
 * Memoised PER REQUEST with React `cache()` (#7877): the overview, every table page and the
 * promotions history each ask this about the same slug in one render, and it is one query.
 *
 * The actor is in the key, not only the slug: `cache()` keys on its arguments, and the answer is
 * the addressed org's. The CALLER reads `currentActor()` on every call (never memoised here), so a
 * call under a different actor is a different key and a fresh query. Module-private, like the memo
 * under `resolveProjectId` (#7748): nothing outside this module can name a scope for it.
 *
 * `userId` does not change this query's answer (the org predicate does); it is in the key so the
 * memo is keyed on the whole actor, as #7748's is, and an actor change of any kind is a fresh query.
 */
const lookupProjectInOrg = cache(
	async (_userId: string, orgId: string, slug: string): Promise<string | null> => {
		const [row] = await getServiceDb()
			.select({ id: projects.id })
			.from(projects)
			.where(and(eq(projects.slug, slug), eq(projects.org_id, orgId)))
			.limit(1);
		return row?.id ?? null;
	},
);

/**
 * The id of the project `slug` names IN THE ACTOR'S ORGANIZATION. Slugs are unique per org, so the
 * same slug can name a project in each of two orgs; the org predicate picks the addressed one, and
 * a slug with no project in this org is a NOT_FOUND. The lookup is memoised per request
 * (`lookupProjectInOrg`); the refusal is built here, per call.
 */
async function resolveProjectInOrg(actor: Actor, slug: string): Promise<string> {
	const projectId = await lookupProjectInOrg(actor.userId, actor.orgId, slug);
	if (projectId === null) throw new ActionRefusal("not-found", "Project not found.");
	return projectId;
}

// ── The canonical environments read ───────────────────────────────────────────────────────────

/**
 * Every environment of `projectId` visible under the scope `(userId, orgId)`, oldest first: THE
 * one base read of a project's environments (#7877). Memoised PER REQUEST with React `cache()`, so
 * the switcher's seed, the overview, the consistency matrix and the reconcile badges it reads, and
 * every table page in one render share one select (#7895).
 *
 * RLS (`withActorScope`) scopes it, exactly as the switcher's read and `getProjectEnvironments`
 * each scoped theirs. It asks the PDP nothing — the switcher's read never did — so every caller
 * that did ask (the overview, the table) still asks, BEFORE it reads this. The scope is in the key
 * for the same reason as `lookupProjectInOrg`'s. Module-private: what it returns is shared between
 * callers, so it is never mutated (sort a copy).
 */
const selectProjectEnvironments = cache(async (userId: string, orgId: string, projectId: string) =>
	withActorScope({ userId, orgId }, (tx) =>
		tx
			.select({
				id: projectEnvironments.id,
				project_id: projectEnvironments.project_id,
				name: projectEnvironments.name,
				stage: projectEnvironments.stage,
				is_default: projectEnvironments.is_default,
				fabric_id: projectEnvironments.fabric_id,
				placement_mode: projectEnvironments.placement_mode,
				status: projectEnvironments.status,
				released_at: projectEnvironments.released_at,
				byo_admission_enforce: projectEnvironments.byo_admission_enforce,
				// The reconcile badges' columns (`getEnvReconcileStates`, #7895): it reads this list too.
				auto_heal: projectEnvironments.auto_heal,
				// NULL once torn down (`liveDeployedHashSql`): the reconcile badges read "deployed, and is
				// the design ahead" from it, and a destroyed environment is neither (beta-r3, 2026-12-21).
				deployed_config_hash: liveDeployedHashSql(),
				last_deployed_at: projectEnvironments.last_deployed_at,
				created_at: projectEnvironments.created_at,
				updated_at: projectEnvironments.updated_at,
			})
			.from(projectEnvironments)
			.where(eq(projectEnvironments.project_id, projectId))
			.orderBy(projectEnvironments.created_at),
	),
);

/** One row of the canonical read, as the database answers it. */
type ProjectEnvironmentRow = Awaited<ReturnType<typeof selectProjectEnvironments>>[number];

/**
 * The canonical read of `projectId`'s environments for `actor`, oldest first — memoised per request,
 * so every reader in one render shares one select. The caller has ALREADY asked the PDP (this asks
 * nothing) and passes the actor that check answered with; RLS scopes the rows to that actor.
 *
 * Exported for the two in-process readers in `"use server"` modules (`getEnvConsistency`,
 * `getEnvReconcileStates`, #7895). It takes an ACTOR, not a `(userId, orgId)` pair, and it is not
 * itself an action: this module is not `"use server"`, so nothing here is POST-able, and the memo
 * underneath stays module-private. The rows are shared: never mutate them (sort a copy).
 */
export function projectEnvironmentsFor(actor: Actor, projectId: string): Promise<ProjectEnvironmentRow[]> {
	return selectProjectEnvironments(actor.userId, actor.orgId, projectId);
}

/**
 * The environment that owns the cluster `env` shares — the `dedicated` one on the same Fabric — or
 * null: for a dedicated environment (it owns its own), or a shared one whose Fabric no environment owns.
 */
function placementHostName(
	rows: readonly Pick<ProjectEnvironmentRow, "id" | "name" | "fabric_id" | "placement_mode">[],
	env: Pick<ProjectEnvironmentRow, "id" | "fabric_id" | "placement_mode">,
): string | null {
	if (env.placement_mode === "dedicated" || env.fabric_id === null) return null;
	const owner = rows.find(
		(r) => r.id !== env.id && r.fabric_id === env.fabric_id && r.placement_mode === "dedicated",
	);
	return owner?.name ?? null;
}

/** The environments with the default first, then oldest first — the order the page lists them in. */
function defaultFirst(rows: readonly ProjectEnvironmentRow[]): ProjectEnvironmentRow[] {
	// A copy: the memoised array is shared with every other reader in the request.
	return [...rows].sort((a, b) => Number(b.is_default) - Number(a.is_default));
}

/**
 * The id of the project `slug` names in the actor's scope, or `null` when it names none — through
 * `resolveProjectId`, so the switcher's read shares the lookup the `[project]` layout and page
 * already made in this render (#7736). A lost session is rethrown (not an empty switcher), and so is
 * every other failure; only the not-found answer is `null`.
 */
async function switcherProjectId(slug: string): Promise<string | null> {
	try {
		return await resolveProjectId(slug);
	} catch (error) {
		if (!(error instanceof UnauthorizedError) && classifyProjectResolveFailure(error) === "not-found") {
			return null;
		}
		throw error;
	}
}

/**
 * The topbar switcher's environments for the project `slug` names (the body of
 * `workspace.environments`): `[]` when the slug names no project in the actor's scope, so the
 * switcher hides. RLS-scoped and PDP-free, as it always was. In a render it is the canonical read
 * (`selectProjectEnvironments`) and the shared slug lookup, so the `[project]` layout's seed costs
 * no query the Environments page below it does not already make.
 *
 * Each row is the slim switcher shape ({@link SwitcherEnv}); the Environments page joins these rows
 * to the overview's per-environment facts by id.
 */
export async function readEnvironmentsForSlug(slug: string): Promise<SwitcherEnv[]> {
	const actor = await currentActor();
	const projectId = await switcherProjectId(slug);
	if (projectId === null) return [];
	const rows = await projectEnvironmentsFor(actor, projectId);
	return rows.map((e) => ({
		id: e.id,
		project_id: e.project_id,
		name: e.name,
		stage: e.stage,
		is_default: e.is_default,
		fabric_id: e.fabric_id,
		placement_mode: e.placement_mode,
	}));
}

/**
 * Binds `projectId` to the actor's organization, then asks the PDP for `view` on it — in that order,
 * so the PDP is never asked about another organization's project. Returns the actor.
 */
async function viewProjectInOrg(projectId: string): Promise<Actor> {
	await assertProjectInActorOrg(await currentActor(), projectId);
	return authorizeRead("view", { type: "project", id: projectId });
}

/** Throws a NOT_FOUND unless every id in `envIds` is an environment of `projectId`. */
async function assertEnvsInProject(actor: Actor, projectId: string, envIds: string[]): Promise<void> {
	const wanted = [...new Set(envIds)];
	const rows = await withActorScope(actor, (tx) =>
		tx
			.select({ id: projectEnvironments.id })
			.from(projectEnvironments)
			.where(
				and(
					eq(projectEnvironments.project_id, projectId),
					inArray(projectEnvironments.id, wanted),
				),
			),
	);
	if (rows.length !== wanted.length) {
		throw new ActionRefusal("not-found", "Environment not found.");
	}
}

// ── Promotions ────────────────────────────────────────────────────────────────────────────────

/**
 * The project's in-flight promotion, or null — one row, never the history. At most one promotion is
 * active per TARGET environment (`env_promotions_one_active_per_target`), so a project with several
 * targets could hold more than one; the newest is the one the page shows, as before. The caller has
 * bound and authorized the project.
 */
async function readActivePromotion(actor: Actor, projectId: string): Promise<PromotionRow | null> {
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select()
			.from(environmentPromotions)
			.where(
				and(
					eq(environmentPromotions.project_id, projectId),
					inArray(environmentPromotions.status, [...IN_FLIGHT]),
				),
			)
			.orderBy(desc(environmentPromotions.created_at))
			.limit(1),
	);
	return row ?? null;
}

/**
 * One keyset page of the project `slug` names: its promotions, newest first (the history table,
 * LST-3 #7485). Bound to the addressed org by slug, then gated on project `view`, exactly as the
 * overview is; the page itself reads in SQL through `queryPromotionsPage` on the actor's RLS scope.
 */
async function readPromotionsPage(
	slug: string,
	request: KeysetPageRequest = { limit: KEYSET_DEFAULT_LIMIT },
): Promise<PromotionsPage> {
	const projectId = await resolveProjectInOrg(await currentActor(), slug);
	const actor = await authorizeRead("view", { type: "project", id: projectId });
	return withActorScope(actor, (tx) => queryPromotionsPage(tx, projectId, request));
}

/** Two-letter initials from a display name (e.g. "Ivo Karadzhov" → "IK"). */
function initialsOf(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return "?";
	if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
	return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * A promotion hydrated for the UI — gate results (from the stored evaluation), approval slots with
 * the approver's name, the source/target env names, the diff, and the initiator. The promotion is
 * resolved within the addressed organization first (`promotionInActorOrg`, #6225), then gated on
 * project `view`; another organization's promotion is a NOT_FOUND.
 */
export async function readPromotionDetail(promotionId: string): Promise<PromotionDetail> {
	const { promotion } = await promotionInActorOrg(promotionId, "view");
	const db = getServiceDb();

	const [envs, approvalRows] = await Promise.all([
		db
			.select({ id: projectEnvironments.id, name: projectEnvironments.name })
			.from(projectEnvironments)
			.where(
				and(
					// The promotion is bound to the org above; its environments are bound to its project.
					eq(projectEnvironments.project_id, promotion.project_id),
					inArray(projectEnvironments.id, [
						promotion.source_environment_id,
						promotion.target_environment_id,
					]),
				),
			),
		db
			.select({
				id: promotionApprovals.id,
				status: promotionApprovals.status,
				required_role: promotionApprovals.required_role,
				comment: promotionApprovals.comment,
				decided_at: promotionApprovals.decided_at,
				approver_name: user.name,
				approver_email: user.email,
			})
			.from(promotionApprovals)
			.leftJoin(user, eq(user.id, promotionApprovals.decided_by))
			.where(eq(promotionApprovals.promotion_id, promotionId)),
	]);
	const nameOf = (id: string) => envs.find((e) => e.id === id)?.name ?? "—";

	const [initiator] = promotion.user_id
		? await db
				.select({ name: user.name, email: user.email })
				.from(user)
				.where(eq(user.id, promotion.user_id))
				.limit(1)
		: [];

	const approvals: PromotionApprovalSlot[] = approvalRows.map((a) => {
		const display = a.approver_name || a.approver_email || null;
		return {
			id: a.id,
			status: a.status,
			name: display,
			initials: display ? initialsOf(display) : null,
			requiredRole: a.required_role,
			comment: a.comment,
			decidedAt: a.decided_at ? a.decided_at.toISOString() : null,
		};
	});

	return {
		id: promotion.id,
		status: promotion.status,
		sourceName: nameOf(promotion.source_environment_id),
		targetName: nameOf(promotion.target_environment_id),
		gates: promotion.gate_evaluations?.results ?? [],
		overall: promotion.gate_evaluations?.overall ?? null,
		approvals,
		approved: approvals.filter((a) => a.status === "approved").length,
		required: approvals.length,
		diff: promotion.diff_summary ?? null,
		initiator: initiator?.name || initiator?.email || null,
		createdAt: promotion.created_at.toISOString(),
	};
}

/**
 * The promotable diff from `sourceId` onto `targetId`, for the promote dialog — computed without
 * side effects. Both environments must belong to the project, and the project to the addressed
 * organization; the same environment on both sides is an empty diff.
 */
export async function readPromotionPreview(
	projectId: string,
	sourceId: string,
	targetId: string,
	includeRemovals: boolean,
): Promise<PromotionPreview> {
	const actor = await viewProjectInOrg(projectId);
	await assertEnvsInProject(actor, projectId, [sourceId, targetId]);
	if (sourceId === targetId) {
		return { sourceId, targetId, diff: { changes: [], summary: [], include_removals: includeRemovals } };
	}
	const source = (await getProjectAsFormData(projectId, sourceId)).formData;
	const target = (await getProjectAsFormData(projectId, targetId)).formData;
	return { sourceId, targetId, diff: diffDesigns(source, target, includeRemovals) };
}

// ── Protection rules ──────────────────────────────────────────────────────────────────────────

/** A protection-rule row reduced to the env-card's "gates into this env" summary. */
function summaryOf(row: ProtectionRow): ProtectionSummary {
	return {
		require_predecessor: row.require_predecessor,
		require_verify_pass: row.require_verify_pass,
		require_approval: row.require_approval,
		min_count: row.approvers?.min_count ?? null,
		soak_minutes: row.soak_minutes,
		cost_delta_threshold: row.cost_delta_threshold,
	};
}

/** All of a project's protection rules, keyed by environment id. The caller bound the project. */
async function readProtectionSummaries(
	actor: Actor,
	projectId: string,
): Promise<Record<string, ProtectionSummary>> {
	const rows = await withActorScope(actor, (tx) =>
		tx
			.select()
			.from(environmentProtectionRules)
			.where(eq(environmentProtectionRules.project_id, projectId)),
	);
	return Object.fromEntries(rows.map((r) => [r.environment_id, summaryOf(r)]));
}

/**
 * One environment's protection rules (null when none are set), for the rules editor. The project is
 * bound to the addressed organization and the environment to the project before the row is read.
 */
export async function readProtectionRules(
	projectId: string,
	environmentId: string,
): Promise<ProtectionRulesRead> {
	const actor = await viewProjectInOrg(projectId);
	await assertEnvsInProject(actor, projectId, [environmentId]);
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select()
			.from(environmentProtectionRules)
			.where(
				and(
					eq(environmentProtectionRules.environment_id, environmentId),
					// Scoped by the same project id the caller was authorized against.
					eq(environmentProtectionRules.project_id, projectId),
				),
			)
			.limit(1),
	);
	return { environmentId, rules: row ?? null };
}

// ── The page's one read ───────────────────────────────────────────────────────────────────────

/**
 * Whether `actor` may `action` on the project — a `can()`, so asking records nothing. Fail-closed:
 * a check that cannot be answered is "no", and the page still renders, read-only.
 */
async function mayOnProject(actor: Actor, action: "edit" | "deploy", projectId: string): Promise<boolean> {
	try {
		return (await getPdp().can(actor, action, { type: "project", id: projectId })).allowed;
	} catch {
		return false;
	}
}

/**
 * Everything the Environments page paints for the project `slug` names in the addressed org.
 *
 * What may degrade and what may not:
 *  - The environment list, the in-flight promotion's detail and the protection rules
 *    are FACTS a person acts on. If any of them fails, the read fails and the page renders its error
 *    — never an empty list, never "no promotion in flight" over a promotion that is, never "no
 *    protection" over gates that exist.
 *  - The consistency matrix and the reconcile badges read every environment's DESIGN, which can throw
 *    for a reason unrelated to the page (a since-deleted cloud identity). They degrade: the matrix to
 *    no rows (it is then not rendered), the badges to "never scanned".
 */
export async function readEnvironmentsOverview(slug: string): Promise<EnvironmentsOverview> {
	const projectId = await resolveProjectInOrg(await currentActor(), slug);
	const actor = await authorizeRead("view", { type: "project", id: projectId });
	const [canManage, canPromote] = await Promise.all([
		mayOnProject(actor, "edit", projectId),
		mayOnProject(actor, "deploy", projectId),
	]);

	// The canonical read: in a render, the same select the switcher's seed and the table made — and
	// the one the matrix and the badges below read again through the memo, not the database (#7895).
	const environments = defaultFirst(await projectEnvironmentsFor(actor, projectId));
	const [consistency, reconcile, active, protectionByEnv] = await Promise.all([
		getEnvConsistency(projectId).catch(
			(): EnvConsistency => ({
				envs: environments.map((e) => ({ id: e.id, name: e.name, stage: e.stage })),
				rows: [],
			}),
		),
		getEnvReconcileStates(projectId).catch((): EnvReconcileState[] => []),
		readActivePromotion(actor, projectId),
		readProtectionSummaries(actor, projectId),
	]);

	// Advisory (the card's "redeploy to apply" note, and whether to offer the setting at all), so it
	// degrades: the setting stays offered, with no note, rather than failing the page.
	const byoAdmission = await readByoAdmissionCardStates(
		projectId,
		new Map(environments.map((e) => [e.id, e.byo_admission_enforce])),
	).catch(() => new Map<string, ByoAdmissionCardState>());

	const activePromotion = active ? await readPromotionDetail(active.id) : null;

	return {
		projectId,
		canManage,
		canPromote,
		// Present only when true, so an unaffected read is the shape it always was.
		...(actor.readOnly === "plan_lapsed" ? { readOnly: true } : {}),
		facts: Object.fromEntries(
			environments.map((e): [string, EnvFacts] => [
				e.id,
				{
					status: e.status,
					updated_at: e.updated_at.toISOString(),
					released_at: e.released_at?.toISOString() ?? null,
					byo_admission_enforce: e.byo_admission_enforce,
					byo_admission_has_charts: byoAdmission.get(e.id)?.hasByoCharts ?? true,
					byo_admission_pending: byoAdmission.get(e.id)?.pending ?? false,
					placement_mode: e.placement_mode,
					placement_host: placementHostName(environments, e),
				},
			]),
		),
		consistency,
		reconcile,
		activePromotion,
		protectionByEnv,
	};
}

/**
 * One keyset page of the Environments TABLE for the project `slug` names (LST-3 #7485): the
 * environments matching `query`, newest first, paged IN MEMORY on the server by
 * `queryEnvironmentsPage` (lib/queries/environments.ts — the source is the request-memoised
 * canonical read, `selectProjectEnvironments`), with the facets over every environment of the
 * project on the first page. Bound to
 * the addressed org and gated on project `view` exactly as the overview is.
 */
async function readEnvironmentsPage(
	slug: string,
	{ cursor, limit = KEYSET_DEFAULT_LIMIT, ...query }: EnvironmentsQuery & Partial<KeysetPageRequest> = {},
): Promise<EnvironmentsPage> {
	const projectId = await resolveProjectInOrg(await currentActor(), slug);
	const actor = await authorizeRead("view", { type: "project", id: projectId });
	// The canonical read: in a render, every table page and the overview share this one select, so a
	// filtered link's page and the pristine page do not each fetch the unfiltered base again.
	const environments = await projectEnvironmentsFor(actor, projectId);
	const facts = environments.map((e) => ({
		id: e.id,
		name: e.name,
		stage: e.stage,
		status: e.status,
		created_at: e.created_at.toISOString(),
	}));
	return queryEnvironmentsPage(facts, query, { cursor, limit });
}

// ── BYO admission report ──────────────────────────────────────────────────────────────────────

/** The latest deploy's BYO admission report for one environment (#6541): what the drawer shows. */
export interface ByoAdmissionReportRead {
	environmentId: string;
	/** Each BYO namespace as the latest deploy left it; empty when there is no report. */
	report: ByoAdmissionNamespaceReport[];
	/** When that deploy was created (ISO); null when there is no report. */
	reportAt: string | null;
}

/**
 * The BYO admission report of `environmentId` in project `projectId`: bound to the actor's org,
 * gated on project `view`, and the environment must be the project's. Read fresh each time the
 * admission drawer opens, because it is what a person consents over.
 */
export async function readByoAdmissionReport(
	projectId: string,
	environmentId: string,
): Promise<ByoAdmissionReportRead> {
	const actor = await viewProjectInOrg(projectId);
	await assertEnvsInProject(actor, projectId, [environmentId]);
	const status = await readGitopsDeployStatus(projectId, environmentId);
	return { environmentId, report: status.byoAdmission, reportAt: status.byoAdmissionReportAt };
}

// ── The procedures ────────────────────────────────────────────────────────────────────────────

const values = z.array(z.string().min(1).max(200)).max(200).optional();

/** The project an Environments read is for: its slug, from the route (the SCOPE, never a filter). */
const projectSlug = z.string().min(1).max(200);

/** The Environments page's overview input: the project alone. Its panels need every environment. */
export const environmentsOverviewInput = z.object({ project: projectSlug });

/**
 * The environments TABLE's query: the project and the bar's filters. Normalized (trimmed, sorted,
 * empty → absent) by the caller, so a pristine list's query is `{ project }` alone and equal views
 * are one query key.
 */
const environmentsListQuery = z.object({
	project: projectSlug,
	search: z.string().max(200).optional(),
	stages: values,
	statuses: values,
});

/** One keyset page of the environments table: the query plus the opaque cursor and the page size. */
const environmentsPageInput = environmentsListQuery.extend(keysetPageInput());

/** What the environments table is asked, without the paging fields — the normalized query, and the key. */
export type EnvironmentsListQuery = z.infer<typeof environmentsListQuery>;

/** One keyset page of the promotions history: the project plus the cursor and the page size. */
const promotionsPageInput = z.object({ project: projectSlug, ...keysetPageInput() });

/**
 * The environments domain's read procedures (ADR 0005 D1, #6120). Every one is a GET (the `query`
 * base). `overview`, the first page of `page` and the first page of `promotions` are prefetched by
 * the Environments page; the dialog reads are fetched when their dialog opens. All of them are
 * invalidated by the real-time bus (`lib/query/topics.ts` → `orpc.environments.key()`, a prefix of
 * every key here, the infinite ones included) — an environment, a promotion, an approval slot or a
 * protection rule changing is an `environments` hint (`lib/db/programmables.sql`) — instead of polled.
 */
export const environmentsRouter = {
	/** The page's panels: every environment, consistency, reconcile, the active promotion, protection. */
	overview: query
		.input(environmentsOverviewInput)
		.handler(({ input: { project } }) => readEnvironmentsOverview(project)),
	/** The environments TABLE: one keyset page of the filtered list, facets on the first page. */
	page: query
		.input(environmentsPageInput)
		.handler(({ input: { project, ...rest } }) => readEnvironmentsPage(project, rest)),
	/** The promotions history: one keyset page, newest first. */
	promotions: query
		.input(promotionsPageInput)
		.handler(({ input: { project, cursor, limit } }) => readPromotionsPage(project, { cursor, limit })),
	/** One environment's latest BYO admission report (the BYO admission drawer, #6541). */
	byoAdmissionReport: query
		.input(z.object({ projectId: z.uuid(), environmentId: z.uuid() }))
		.handler(({ input }) => readByoAdmissionReport(input.projectId, input.environmentId)),
	/** One environment's protection rules (the rules editor). */
	protectionRules: query
		.input(z.object({ projectId: z.uuid(), environmentId: z.uuid() }))
		.handler(({ input }) => readProtectionRules(input.projectId, input.environmentId)),
	/** The promotable diff between two of a project's environments (the promote dialog). */
	promotionPreview: query
		.input(
			z.object({
				projectId: z.uuid(),
				sourceId: z.uuid(),
				targetId: z.uuid(),
				includeRemovals: z.boolean(),
			}),
		)
		.handler(({ input }) =>
			readPromotionPreview(input.projectId, input.sourceId, input.targetId, input.includeRemovals),
		),
};
