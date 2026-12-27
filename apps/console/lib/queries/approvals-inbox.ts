// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE APPROVALS INBOX READ (approvals final design 2026-12-26, §9 items 3–6 and 10). The inbox's rail
// has three tabs — Waiting on you, On others, Decided — and every one is a SERVER filter, never a split
// the browser makes over a page:
//
//   · WAITING ON YOU: pending requests inside their window that the viewer can decide, including the
//     ones a rule blocks from approving (they can still be denied). Soonest expiry first.
//   · ON OTHERS: pending requests the viewer cannot decide — no permission, not a console person, or
//     their own under the second-person rule (`self_approval`). Soonest expiry first, each saying who can.
//   · DECIDED: everything that is no longer waiting. Newest first.
//
// ONE LIST, TWO TABLES. Plan approvals (`apply_approvals`) and access changes (`access_change_requests`)
// are rows of the same list: each table is read under the SAME keyset order and cursor, and the two
// sorted streams are merged and cut once. That is the UNION ALL the design names, done as a merge of
// two keyset reads (each reads at most a page more than it needs), so each table keeps its own row
// security, predicates and indexes. An access change is visible only to a viewer who may see access
// changes at all (`mayViewAccessChanges`, the access settings' bar), as its own reads are.
//
// THE WAITING TABS ARE BOUNDED. Live requests expire within the org's window (60 minutes by default, 24
// hours at most), and an org holds at most ACCESS_CHANGE_PENDING_MAX waiting access changes, so the
// waiting set is small. Tab membership needs the PDP and the org's policy, which SQL cannot ask, so a
// waiting page reads up to WAITING_SCAN rows after the cursor, decides each row's tab with the same
// functions the decision re-checks with (`resolveApproveBlock`, `accessChangeApproveBlock`), keeps the
// tab asked for, and cuts. If a scan comes back full without filling the page, the cursor still
// advances past what it scanned, so nothing past the bound is unreachable. The rail is therefore a
// KEYSET list end to end (no `bounded` decision is needed in apps/console/list-standard/: nothing is
// unpaged; the scan bound is a per-page cost cap, not a cap on what can be reached). If a very large
// org ever makes this slow, the fix is a partial index `WHERE status = 'pending'` — the first migration
// this read would need.
//
// ORDERS AND CURSORS. Waiting: `(expires_at, id)` ascending, an ascending cursor (keyset.ts `a1`).
// Decided: `(created_at, id)` descending, the standard cursor (`v1`). The cursor carries its order, so
// one tab's cursor handed to another is refused, never misread.

import { and, eq, gt, lte, ne, or, type SQL } from "drizzle-orm";
import { accessChangeApproveBlock, mayDecideAccessChanges, mayViewAccessChanges } from "@/lib/approvals/access-change/decide";
import {
	type AccessChangeItem,
	accessChangeFacetCounts,
	listAccessChangesForInbox,
} from "@/lib/approvals/access-change/read";
import { type AgentPolicy, readAgentPolicy, readProjectTarget } from "@/lib/approvals/context";
import { type ApproveBlockReason, resolveApproveBlock } from "@/lib/approvals/decidable";
import { type DeciderQuestion, type Deciders, decidersFor } from "@/lib/approvals/deciders";
import { type EnterpriseAgentPolicy, enterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import { approvalVerb } from "@/lib/approvals/policy";
import { changedResources, type ReviewKind, reviewKind } from "@/lib/approvals/review-kind";
import { getPdp } from "@/lib/authz";
import type { Actor, CredentialKind } from "@/lib/authz/types";
import type { Tx } from "@/lib/db";
import { applyApprovals } from "@/lib/db/schema";
import { actorCredential, approvalOperation, type EnvironmentStage } from "@/lib/db/schema/enums";
import {
	type ApprovalFacets,
	type ApprovalListItem,
	filterConditions,
	approvalFacets,
	emptyFacets,
	scopeConditions,
	selectApprovalItems,
} from "./approvals";
import { type FacetOption, narrowTo, nonEmpty, searchTerm } from "./facets";
import {
	type KeysetListPage,
	type KeysetPosition,
	encodeKeysetAscCursor,
	keysetAfter,
	keysetAscAfter,
	keysetAscOrderBy,
	keysetAscPageInMemory,
	keysetListPage,
	keysetOrderBy,
	keysetPageInMemory,
	keysetSortKey,
} from "./keyset";

/** The rail's tabs. */
export const INBOX_VIEWS = ["mine", "others", "decided"] as const;
/** One rail tab. */
export type InboxView = (typeof INBOX_VIEWS)[number];
/** The two waiting tabs a row can belong to. */
export type WaitingTab = Exclude<InboxView, "decided">;

/** The most rows one waiting page scans after its cursor (the list standard's server cap). */
export const WAITING_SCAN = 200;

/** The operation value an access change is listed and filtered under. */
export const ACCESS_OPERATION = "access";

/** The inbox's filters: the three facets and the search. Arrive as client strings; narrowed here. */
export interface InboxFilter {
	/** `deploy` / `destroy` / `release` / `delete_project` / `access`. */
	operation?: string[];
	/** Requested through: credential kinds. */
	credential?: string[];
	/** Environment ids. */
	environment?: string[];
	search?: string;
}

/** What every inbox row says about the viewer and the request, beside the request itself. */
interface InboxRowFacts {
	/** The waiting tab the row is in; null on Decided. */
	tab: WaitingTab | null;
	/** Why Approve is unavailable to the viewer while the row waits (a rule, or the second-person rule). */
	block: ApproveBlockReason | null;
	/** Why it is approved only in the full review, for this viewer; null when it may be approved in place. */
	review_kind: ReviewKind | null;
	/** Who can decide it, on On others rows. */
	deciders: Deciders | null;
}

/** A plan approval as an inbox row. */
export interface InboxApprovalRow extends ApprovalListItem, InboxRowFacts {
	kind: "approval";
}

/** An access change as an inbox row. */
export interface InboxAccessRow extends AccessChangeItem, InboxRowFacts {
	kind: "access";
}

/** One inbox row. */
export type InboxRow = InboxApprovalRow | InboxAccessRow;

/** The inbox's first-page facts: the facets, and what the viewer can do at all. */
export interface InboxFacets extends ApprovalFacets {
	/** The viewer can decide something here: a console person with a deciding verb somewhere, or access changes. */
	viewerDecides: boolean;
}

/** One inbox page. */
export type InboxPage = KeysetListPage<InboxRow, InboxFacets>;

/** One inbox page request: the cursor arrives raw, decoded by the procedure in the view's own order. */
export interface InboxPageRequest {
	cursor?: KeysetPosition;
	limit: number;
}

/** The narrowed filter: which tables it admits, and its predicates. */
interface NarrowedFilter {
	/** Plan operations admitted (undefined = all). */
	operations: string[] | undefined;
	/** Access changes admitted. */
	access: boolean;
	/** Plan approvals admitted (false when the operation filter names only `access`). */
	plans: boolean;
	credential: CredentialKind[] | undefined;
	environment: string[] | undefined;
	search: string | undefined;
}

/** Narrows the client strings once. An environment filter admits no access change (they name none). */
function narrow(filter: InboxFilter): NarrowedFilter {
	const ops = nonEmpty(filter.operation);
	const planOps = narrowTo(approvalOperation.enumValues, ops);
	const environment = nonEmpty(filter.environment)?.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
	const wantsAccess = ops === undefined || ops.includes(ACCESS_OPERATION);
	return {
		operations: ops === undefined ? undefined : (planOps ?? []),
		plans: ops === undefined || (planOps?.length ?? 0) > 0,
		access: wantsAccess && !environment?.length,
		credential: narrowTo(actorCredential.enumValues, filter.credential),
		environment: environment?.length ? environment : undefined,
		search: searchTerm(filter.search),
	};
}

/** What the tab split needs about the viewer and the org, read once per page. */
interface DecisionContext {
	actor: Actor;
	tx: Tx;
	policy: AgentPolicy;
	enterprise: EnterpriseAgentPolicy | null;
	/** The org requires a second approver on production. */
	secondPersonRule: boolean;
	/** The viewer is a console person (no token, no ceiling). */
	person: boolean;
	mayDecideAccess: boolean;
}

/** Reads the decision context for `actor`. */
async function decisionContext(tx: Tx, actor: Actor): Promise<DecisionContext> {
	const [policy, enterprise, mayDecideAccess] = await Promise.all([
		readAgentPolicy(tx, actor.orgId),
		enterpriseAgentPolicy(),
		mayDecideAccessChanges(actor),
	]);
	const secondPersonRule = enterprise
		? await enterprise.sessionApplyNeedsSecondPerson(actor.orgId, policy, "deploy", "production")
		: false;
	return {
		actor,
		tx,
		policy,
		enterprise,
		secondPersonRule,
		person: actor.credential === "session" && !actor.ceiling,
		mayDecideAccess,
	};
}

/** The stage a pending approval acts on: its environment's, or for a project delete the project's. */
async function stageOf(ctx: DecisionContext, a: ApprovalListItem): Promise<EnvironmentStage> {
	if (a.environment_stage) return a.environment_stage;
	if (a.operation === "delete_project") return (await readProjectTarget(ctx.tx, a.project_id))?.stage ?? "production";
	return "production";
}

/** The facts of waiting plan approvals for the viewer: tab, block and review kind, by id. */
async function approvalFacts(ctx: DecisionContext, items: readonly ApprovalListItem[]): Promise<Map<string, InboxRowFacts>> {
	const out = new Map<string, InboxRowFacts>();
	if (items.length === 0) return out;
	const decisions = ctx.person
		? await getPdp().bulkCheck(
				ctx.actor,
				items.map((a) => ({ action: approvalVerb(a.operation), resource: { type: "project" as const, id: a.project_id } })),
			)
		: [];
	for (const [i, a] of items.entries()) {
		const canDecide = ctx.person && decisions[i]?.allowed === true;
		const stage = await stageOf(ctx, a);
		const block = canDecide
			? await resolveApproveBlock(
					{
						org_id: ctx.actor.orgId,
						operation: a.operation,
						requester_credential: a.requester_credential,
						requester_credential_ref: a.requester_credential_ref,
						requester_user_id: a.requester_user_id,
					},
					{ policy: ctx.policy, stage, deciderUserId: ctx.actor.userId },
					ctx.enterprise,
				)
			: null;
		const tab: WaitingTab = !canDecide || block?.reason === "self_approval" ? "others" : "mine";
		out.set(a.id, {
			tab,
			block: block?.reason ?? null,
			review_kind: reviewKind({
				operation: a.operation,
				status: a.status,
				canApprove: canDecide && block === null,
				resourceCount: changedResources(a.plan_counts),
				stage: a.environment_stage ?? (a.operation === "delete_project" ? stage : null),
				secondPersonRule: ctx.secondPersonRule,
				deciderIsRequester: a.requester_user_id === ctx.actor.userId,
			}),
			deciders: null,
		});
	}
	return out;
}

/** The facts of waiting access changes for the viewer. An access change is never a full-review kind. */
async function accessFacts(ctx: DecisionContext, items: readonly AccessChangeItem[]): Promise<Map<string, InboxRowFacts>> {
	const out = new Map<string, InboxRowFacts>();
	for (const r of items) {
		const block = ctx.mayDecideAccess
			? await accessChangeApproveBlock({ ...r, org_id: ctx.actor.orgId }, ctx.policy, ctx.enterprise, ctx.actor.userId)
			: null;
		out.set(r.id, {
			tab: !ctx.mayDecideAccess || block?.reason === "self_approval" ? "others" : "mine",
			block: block?.reason ?? null,
			review_kind: null,
			deciders: null,
		});
	}
	return out;
}

/** Fills in who can decide each On others row, asked of the PDP (lib/approvals/deciders.ts). */
async function withDeciders(ctx: DecisionContext, rows: InboxRow[]): Promise<InboxRow[]> {
	const others = rows.filter((r) => r.tab === "others");
	if (others.length === 0) return rows;
	// The requester is left out when the org's different-approver rule would refuse them.
	const refusesRequester = new Map<string, boolean>();
	for (const r of others) {
		if (refusesRequester.has(r.requester_user_id)) continue;
		const refusal = ctx.enterprise
			? await ctx.enterprise.approverRefusal(ctx.actor.orgId, ctx.policy, r.requester_user_id, r.requester_user_id)
			: null;
		refusesRequester.set(r.requester_user_id, refusal !== null);
	}
	const questions: DeciderQuestion[] = others.map((r) => ({
		key: r.id,
		action: r.kind === "access" ? "manage_members" : approvalVerb(r.operation),
		resource: r.kind === "access" ? { type: "member" } : { type: "project", id: r.project_id },
		exclude: refusesRequester.get(r.requester_user_id) ? r.requester_user_id : null,
	}));
	const answers = await decidersFor(ctx.actor, questions);
	return rows.map((r) => (r.tab === "others" ? { ...r, deciders: answers.get(r.id) ?? null } : r));
}

/** The plan approvals' waiting predicate: stored pending and inside the window. */
function waitingPredicate(now: Date): SQL | undefined {
	return and(eq(applyApprovals.status, "pending"), gt(applyApprovals.expires_at, now));
}

/** Everything that is not waiting: decided, used, voided, or past its window. */
function decidedPredicate(now: Date): SQL | undefined {
	return or(ne(applyApprovals.status, "pending"), lte(applyApprovals.expires_at, now));
}

/** The plan approvals' predicates under the narrowed filter (operation narrowed to plan operations). */
function planFilter(f: NarrowedFilter): (SQL | undefined)[] {
	return filterConditions({
		operation: f.operations,
		credential: f.credential,
		environment: f.environment,
		search: f.search,
	});
}

/** A waiting page of one tab. */
async function waitingPage(
	tx: Tx,
	actor: Actor,
	projectIds: readonly string[],
	f: NarrowedFilter,
	tab: WaitingTab,
	page: InboxPageRequest,
	mayViewAccess: boolean,
	now: Date,
): Promise<{ rows: InboxRow[]; nextCursor: string | null }> {
	const expiresKey = keysetSortKey(applyApprovals.expires_at);
	const [plans, access, ctx] = await Promise.all([
		f.plans && projectIds.length
			? selectApprovalItems(
					tx,
					actor.orgId,
					and(
						...scopeConditions(actor.orgId, projectIds),
						...planFilter(f),
						waitingPredicate(now),
						keysetAscAfter(expiresKey, applyApprovals.id, page.cursor),
					),
					keysetAscOrderBy(expiresKey, applyApprovals.id),
					WAITING_SCAN,
					now,
				)
			: Promise.resolve([]),
		f.access && mayViewAccess
			? listAccessChangesForInbox(
					tx,
					actor.orgId,
					{ waiting: true, cursor: page.cursor, limit: WAITING_SCAN, credential: f.credential, search: f.search },
					now,
				)
			: Promise.resolve([]),
		decisionContext(tx, actor),
	]);
	// A row whose plan moved reads `superseded` (viewOf): it is no longer waiting on anyone.
	const live = plans.filter((a) => a.status === "pending");
	const [planFacts, changeFacts] = await Promise.all([approvalFacts(ctx, live), accessFacts(ctx, access)]);
	const scanned: InboxRow[] = [
		...live.flatMap((a): InboxRow[] => {
			const facts = planFacts.get(a.id);
			return facts ? [{ ...a, ...facts, kind: "approval" }] : [];
		}),
		...access.flatMap((r): InboxRow[] => {
			const facts = changeFacts.get(r.id);
			return facts ? [{ ...r, ...facts, kind: "access" }] : [];
		}),
	];
	// Both reads already start strictly after the cursor; the pager orders the merge and cuts it.
	const cut = keysetAscPageInMemory(
		scanned.filter((r) => r.tab === tab),
		{ limit: page.limit },
		(r) => ({ at: r.expires_at, id: r.id }),
	);
	const rows = cut.rows;
	let nextCursor = cut.nextCursor;
	// A full scan that did not fill the page: advance past everything scanned, so rows beyond the
	// bound stay reachable through "Load more".
	if (nextCursor === null && (plans.length === WAITING_SCAN || access.length === WAITING_SCAN)) {
		const frontier = sortAsc([...plans, ...access]).at(-1);
		if (frontier) nextCursor = encodeKeysetAscCursor({ at: frontier.expires_at, id: frontier.id });
	}
	return { rows: tab === "others" ? await withDeciders(ctx, rows) : rows, nextCursor };
}

/** Rows sorted by (expires_at, id) ascending, the waiting tabs' order. */
function sortAsc<Row extends { expires_at: string; id: string }>(rows: readonly Row[]): Row[] {
	return [...rows].sort(
		(a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
}

/** A Decided page: both tables under the descending keyset, merged and cut once. */
async function decidedPage(
	tx: Tx,
	actor: Actor,
	projectIds: readonly string[],
	f: NarrowedFilter,
	page: InboxPageRequest,
	mayViewAccess: boolean,
	now: Date,
): Promise<{ rows: InboxRow[]; nextCursor: string | null }> {
	const createdKey = keysetSortKey(applyApprovals.created_at);
	const fetch = page.limit + 1;
	const [plans, access] = await Promise.all([
		f.plans && projectIds.length
			? selectApprovalItems(
					tx,
					actor.orgId,
					and(
						...scopeConditions(actor.orgId, projectIds),
						...planFilter(f),
						decidedPredicate(now),
						keysetAfter(createdKey, applyApprovals.id, page.cursor),
					),
					keysetOrderBy(createdKey, applyApprovals.id),
					fetch,
					now,
				)
			: Promise.resolve([]),
		f.access && mayViewAccess
			? listAccessChangesForInbox(
					tx,
					actor.orgId,
					{ waiting: false, cursor: page.cursor, limit: fetch, credential: f.credential, search: f.search },
					now,
				)
			: Promise.resolve([]),
	]);
	const none = { tab: null, block: null, review_kind: null, deciders: null } as const;
	const universe: InboxRow[] = [
		...plans.map((a): InboxRow => ({ ...a, ...none, kind: "approval" })),
		...access.map((r): InboxRow => ({ ...r, ...none, kind: "access" })),
	];
	// Both reads already start strictly after the cursor; the in-memory pager orders the merge and cuts it.
	return keysetPageInMemory(universe, { limit: page.limit }, (r) => ({ at: r.created_at, id: r.id }));
}

/** The facets over the unfiltered universe: the plan approvals' pass plus the access changes' counts. */
async function inboxFacets(
	tx: Tx,
	actor: Actor,
	projectIds: readonly string[],
	mayViewAccess: boolean,
): Promise<{ facets: InboxFacets; universeEmpty: boolean }> {
	const [plan, access, decides] = await Promise.all([
		projectIds.length ? approvalFacets(tx, actor.orgId, projectIds) : Promise.resolve(emptyFacets()),
		mayViewAccess ? accessChangeFacetCounts(tx, actor.orgId) : Promise.resolve(new Map<CredentialKind, number>()),
		viewerDecides(actor, projectIds),
	]);
	const accessTotal = [...access.values()].reduce((n, c) => n + c, 0);
	const credential = new Map<string, number>(plan.credential.map((o) => [o.value, o.count]));
	for (const [kind, n] of access) credential.set(kind, (credential.get(kind) ?? 0) + n);
	const operation: FacetOption[] = [...plan.operation, ...(mayViewAccess ? [{ value: ACCESS_OPERATION, label: null, count: accessTotal }] : [])];
	const facets: InboxFacets = {
		...plan,
		operation,
		credential: actorCredential.enumValues
			.filter((c) => credential.has(c))
			.map((c) => ({ value: c, label: null, count: credential.get(c) ?? 0 })),
		viewerDecides: decides,
	};
	const universeEmpty = plan.status.every((o) => o.count === 0) && accessTotal === 0;
	return { facets, universeEmpty };
}

/**
 * Whether the viewer can decide anything here: a console person (no token, no ceiling) who holds a
 * deciding verb on a viewable project, or who may decide access changes. A read-only viewer's rail is
 * Waiting · Decided only (design §4).
 */
async function viewerDecides(actor: Actor, projectIds: readonly string[]): Promise<boolean> {
	if (actor.credential !== "session" || actor.ceiling) return false;
	if (await mayDecideAccessChanges(actor)) return true;
	if (projectIds.length === 0) return false;
	const pdp = getPdp();
	const [deploy, destroy, release] = await Promise.all([
		pdp.listAccessible(actor, "deploy", "project"),
		pdp.listAccessible(actor, "destroy", "project"),
		pdp.listAccessible(actor, "release", "project"),
	]);
	const viewable = new Set(projectIds);
	return [...deploy, ...destroy, ...release].some((id) => viewable.has(id));
}

/**
 * One page of the inbox's tab `view` for `actor`, who may view `projectIds`, in `tx` (the actor's scoped
 * transaction). The first page (no cursor) carries the facets over the unfiltered universe and whether
 * that universe is empty; a later page carries neither.
 */
export async function queryInboxPage(
	tx: Tx,
	actor: Actor,
	projectIds: readonly string[],
	view: InboxView,
	filter: InboxFilter,
	page: InboxPageRequest,
	now: Date = new Date(),
): Promise<InboxPage> {
	const f = narrow(filter);
	const mayViewAccess = await mayViewAccessChanges(actor);
	const cut =
		view === "decided"
			? await decidedPage(tx, actor, projectIds, f, page, mayViewAccess, now)
			: await waitingPage(tx, actor, projectIds, f, view, page, mayViewAccess, now);
	if (page.cursor) return keysetListPage(cut, null);
	return keysetListPage(cut, await inboxFacets(tx, actor, projectIds, mayViewAccess));
}

/**
 * The first `limit` rows of Waiting on you, and whether more wait: the notifications bell's read
 * (feedback-system SPEC §5.5 item 2). The SAME tab membership as the inbox — the same scan, and the
 * same decider functions the decision re-checks with — without the facet pass, which the bell never
 * shows.
 */
export async function queryWaitingOnViewer(
	tx: Tx,
	actor: Actor,
	projectIds: readonly string[],
	limit: number,
	now: Date = new Date(),
): Promise<{ rows: InboxRow[]; more: boolean }> {
	const mayViewAccess = await mayViewAccessChanges(actor);
	const cut = await waitingPage(tx, actor, projectIds, narrow({}), "mine", { limit }, mayViewAccess, now);
	return { rows: cut.rows, more: cut.nextCursor !== null };
}
