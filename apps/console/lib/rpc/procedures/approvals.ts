// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE APPROVALS READS (AGT-L2, gap G2 and G14; approvals final design 2026-12-26). `inbox` backs the
// inbox's rail (lib/queries/approvals-inbox.ts): its three tabs are server filters, access changes are
// rows of the same list, and the waiting tabs page soonest-expiry first. `get` also answers who can
// decide, when the blocking rule changed, whether Approve lives only in the full review, and until
// when the viewer's sign-in may decide. `list` backs the approvals list at
// `/[org]/~/approvals`, one keyset page at a time with the facets on the first page; `get` backs the
// decision sheet (`?approval=<id>`), and carries whether the viewer may decide and, if Approve is
// unavailable, why — computed with the same functions `decideApproval` re-checks with.
//
// Visibility: an approval is listed when its project is one the viewer may `view` (the PDP's answer,
// `viewableProjectIds`), in the org the read router resolved for the request's address. Deciding is
// `deploy` / `destroy` on the project, as `decideApproval` asks.

import { z } from "zod";
import { accessChangesRouter } from "@/lib/approvals/access-change/rpc";
import { type ApprovalBell, readApprovalBell } from "@/lib/approvals/bell";
import { readAgentPolicy, readProjectTarget } from "@/lib/approvals/context";
import { readApproveBlock, type ApproveBlock } from "@/lib/approvals/decidable";
import { type Deciders, decidersFor, policyChangedAt } from "@/lib/approvals/deciders";
import { enterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import { type ApprovalEvent, assembleApprovalEvents, readApprovalEventFacts } from "@/lib/approvals/events";
import { approvalVerb } from "@/lib/approvals/policy";
import { changedResources, type ReviewKind, reviewKind } from "@/lib/approvals/review-kind";
import { sessionFreshUntil } from "@/lib/approvals/session-freshness";
import { getPdp } from "@/lib/authz";
import { authorizeQuiet } from "@/lib/authz/guard";
import { withActorScope } from "@/lib/db";
import { viewableProjectIds } from "@/lib/jobs/visibility";
import {
	type ApprovalDetail,
	type ApprovalPage,
	queryApprovalsPage,
	readApprovalDetail,
} from "@/lib/queries/approvals";
import { INBOX_VIEWS, type InboxPage, type InboxView, queryInboxPage } from "@/lib/queries/approvals-inbox";
import {
	decodeKeysetAscCursor,
	decodeKeysetCursor,
	KEYSET_DEFAULT_LIMIT,
	KEYSET_MAX_LIMIT,
	type KeysetPageRequest,
	keysetPageInput,
} from "@/lib/queries/keyset";
import { query } from "@/lib/rpc/base";

/** A facet's selected values, as the URL carries them. */
const facetValues = z.array(z.string().max(64)).max(20).optional();

/** The decision sheet's answer: the approval, and what the viewer may do with it. */
export interface ApprovalSheet {
	approval: ApprovalDetail;
	/** The viewer may decide this request (a console person with deploy/destroy on its project). */
	canDecide: boolean;
	/** Why Approve is unavailable, or null. Only meaningful while the request is waiting. */
	approveBlock: ApproveBlock | null;
	/** When the org's policy changed to the rule in `approveBlock`, from the audit log; null when unknown. */
	blockSince: string | null;
	/** Why Approve lives only in the full review for this viewer (design §2); null when it may be approved in place. */
	reviewKind: ReviewKind | null;
	/**
	 * Who can decide it, while it waits — the viewer first when they can, the requester apart when the
	 * different-approver rule refuses them. Null once it is no longer waiting.
	 */
	deciders: Deciders | null;
	/**
	 * Until when the viewer's sign-in is fresh enough to decide (`DECIDER_SESSION_MAX_AGE_MS` after it
	 * began), from the same session the decision reads; null for a viewer with no console session. The
	 * page compares it with the clock and offers "Sign in again" before the click (design §4).
	 */
	sessionFreshUntil: string | null;
}

/** One page of the approvals list for the request's actor. */
async function readApprovalsPage(
	filter: Parameters<typeof queryApprovalsPage>[3],
	page: KeysetPageRequest,
): Promise<ApprovalPage> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const projectIds = await viewableProjectIds(actor);
	return withActorScope(actor, (tx) =>
		queryApprovalsPage(tx, actor.orgId, projectIds, filter, page),
	);
}

/**
 * The decision sheet's read for approval `id`, or null when the viewer cannot see it. Also the Jobs
 * page's Approval tab's (`jobs.approvalReview`), so the two cannot disagree about who may decide.
 */
export async function readApprovalSheet(id: string): Promise<ApprovalSheet | null> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const projectIds = await viewableProjectIds(actor);
	const approval = await withActorScope(actor, (tx) => readApprovalDetail(tx, actor.orgId, projectIds, id));
	if (!approval) return null;
	// The verb a decider needs: the operation itself, or `destroy` for a project delete (#8877).
	const allowed = await getPdp().can(actor, approvalVerb(approval.operation), { type: "project", id: approval.project_id });
	const canDecide = allowed.allowed && actor.credential === "session" && !actor.ceiling;
	const pending = approval.status === "pending";
	const facts = pending
		? await withActorScope(actor, async (tx) => {
				const approveBlock = await readApproveBlock(
					tx,
					{
						org_id: actor.orgId,
						project_id: approval.project_id,
						environment_id: approval.environment_id,
						plan_job_id: approval.plan_job_id,
						operation: approval.operation,
						requester_credential: approval.requester_credential,
						requester_credential_ref: approval.requester_credential_ref,
						requester_user_id: approval.requester_user_id,
					},
					actor.userId,
				);
				const policy = await readAgentPolicy(tx, actor.orgId);
				const enterprise = await enterpriseAgentPolicy();
				const secondPersonRule = enterprise
					? await enterprise.sessionApplyNeedsSecondPerson(actor.orgId, policy, "deploy", "production")
					: false;
				const stage =
					approval.environment_stage ??
					(approval.operation === "delete_project" ? ((await readProjectTarget(tx, approval.project_id))?.stage ?? null) : null);
				const requesterRefused = enterprise
					? (await enterprise.approverRefusal(actor.orgId, policy, approval.requester_user_id, approval.requester_user_id)) !== null
					: false;
				return { approveBlock, secondPersonRule, stage, requesterRefused };
			})
		: null;
	const approveBlock = facts?.approveBlock ?? null;
	// Who can decide is asked for every waiting request, not only one the viewer cannot approve: the
	// Jobs Approval tab names the deciders, the viewer first, either way (Jobs final design §4, S5).
	const [deciders, blockSince, freshUntil] = await Promise.all([
		pending
			? decidersFor(actor, [
					{
						key: approval.id,
						action: approvalVerb(approval.operation),
						resource: { type: "project", id: approval.project_id },
						exclude: facts?.requesterRefused ? approval.requester_user_id : null,
					},
				]).then((m) => m.get(approval.id) ?? null)
			: Promise.resolve(null),
		approveBlock && approveBlock.reason !== "self_approval" ? policyChangedAt(actor.orgId, approveBlock.reason) : Promise.resolve(null),
		sessionFreshUntil(actor),
	]);
	return {
		approval,
		canDecide,
		approveBlock,
		blockSince,
		reviewKind: reviewKind({
			operation: approval.operation,
			status: approval.status,
			canApprove: canDecide && approveBlock === null,
			resourceCount: changedResources(approval.plan_counts),
			stage: facts?.stage ?? null,
			secondPersonRule: facts?.secondPersonRule ?? false,
			deciderIsRequester: approval.requester_user_id === actor.userId,
		}),
		deciders,
		sessionFreshUntil: freshUntil,
	};
}

/** One request's story: its id, and what happened to it in order. */
export interface ApprovalStory {
	id: string;
	events: ApprovalEvent[];
}

/**
 * What happened to approval `id`, in order (the full review's Conversation tab), or null when the viewer
 * cannot see it. Visibility is the request's own read: the same projects, the same org.
 */
async function readApprovalEvents(id: string): Promise<ApprovalStory | null> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const projectIds = await viewableProjectIds(actor);
	return withActorScope(actor, async (tx) => {
		const approval = await readApprovalDetail(tx, actor.orgId, projectIds, id);
		if (!approval) return null;
		return { id: approval.id, events: assembleApprovalEvents(approval, await readApprovalEventFacts(tx, actor.orgId, approval)) };
	});
}

/**
 * A raw inbox cursor decoded in the order of `view`: ascending for the waiting tabs, descending for
 * Decided. Null when it is not a cursor of that order — the procedure answers that as BAD_REQUEST.
 */
function inboxCursor(view: InboxView, raw: string | undefined): { ok: true; cursor: KeysetPageRequest["cursor"] } | { ok: false } {
	if (raw === undefined) return { ok: true, cursor: undefined };
	const cursor = view === "decided" ? decodeKeysetCursor(raw) : decodeKeysetAscCursor(raw);
	return cursor ? { ok: true, cursor } : { ok: false };
}

/** One page of the inbox's tab for the request's actor. */
async function readInboxPage(
	view: InboxView,
	filter: Parameters<typeof queryInboxPage>[4],
	page: KeysetPageRequest,
): Promise<InboxPage> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const projectIds = await viewableProjectIds(actor);
	return withActorScope(actor, (tx) => queryInboxPage(tx, actor, projectIds, view, filter, page));
}

/** The notifications bell's approval entries for the request's actor (lib/approvals/bell.ts). */
async function readBell(): Promise<ApprovalBell> {
	const actor = await authorizeQuiet("view", { type: "org" });
	const projectIds = await viewableProjectIds(actor);
	return withActorScope(actor, (tx) => readApprovalBell(tx, actor, projectIds));
}

/**
 * The approvals domain's reads. `list` pages with no `cursor` for the first page and the previous
 * page's `nextCursor` after that; its filters are applied in the query, and the first page carries
 * the facet counts over the viewer's unfiltered approvals. `get` answers NOT_FOUND — never an empty
 * value — for an approval the viewer cannot see, so the sheet can show "not available" distinctly
 * from an error. `bell` is the notifications bell's share (lib/approvals/bell.ts). `accessChanges`
 * holds the reads of the access changes agents asked a person to approve (EDN-P1,
 * lib/approvals/access-change/rpc.ts).
 */
export const approvalsRouter = {
	accessChanges: accessChangesRouter,
	/** What the notifications bell shows of this domain: requests waiting on you, decisions on yours. */
	bell: query.handler(() => readBell()),
	inbox: query
		.input(
			z
				.object({
					view: z.enum(INBOX_VIEWS).default("mine"),
					operation: facetValues,
					credential: facetValues,
					environment: facetValues,
					search: z.string().max(200).optional(),
					// Raw here, decoded below in the view's own order, so one tab's cursor cannot walk another.
					cursor: z.string().max(512).optional(),
					limit: z.number().int().min(1).max(KEYSET_MAX_LIMIT).default(KEYSET_DEFAULT_LIMIT),
				})
				.transform(({ cursor, ...rest }, ctx) => {
					const decoded = inboxCursor(rest.view, cursor);
					if (!decoded.ok) {
						// A refusal (400), never "page one": a silent restart re-shows rows already seen.
						ctx.addIssue({ code: "custom", message: "Malformed list cursor.", path: ["cursor"] });
						return z.NEVER;
					}
					return { ...rest, position: decoded.cursor };
				}),
		)
		.handler(({ input }) =>
			readInboxPage(
				input.view,
				{ operation: input.operation, credential: input.credential, environment: input.environment, search: input.search },
				{ cursor: input.position, limit: input.limit },
			),
		),
	list: query
		.input(
			z.object({
				status: facetValues,
				operation: facetValues,
				credential: facetValues,
				environment: facetValues,
				search: z.string().max(200).optional(),
				...keysetPageInput(),
			}),
		)
		.handler(({ input }) =>
			readApprovalsPage(
				{
					status: input.status,
					operation: input.operation,
					credential: input.credential,
					environment: input.environment,
					search: input.search,
				},
				{ cursor: input.cursor, limit: input.limit },
			),
		),
	get: query.input(z.object({ id: z.string().uuid() })).handler(async ({ input, errors }) => {
		const sheet = await readApprovalSheet(input.id);
		if (!sheet) throw errors.NOT_FOUND({ message: "This approval isn't available to you." });
		return sheet;
	}),
	/** What happened to one request, in order: asked, replaced, planned, verified, decided, run. */
	events: query.input(z.object({ id: z.string().uuid() })).handler(async ({ input, errors }) => {
		const events = await readApprovalEvents(input.id);
		if (!events) throw errors.NOT_FOUND({ message: "This approval isn't available to you." });
		return events;
	}),
};
