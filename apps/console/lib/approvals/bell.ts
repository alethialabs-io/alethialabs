// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE APPROVALS' SHARE OF THE NOTIFICATIONS BELL (feedback-system SPEC §5.5, items 2 and 3). The bell
// is the durable record of what concerns the person personally, so it carries two kinds of approval
// entry and nothing else from this domain:
//
//   · WAITING ON YOU — the first rows of the inbox's Waiting on you tab, read by the inbox's own
//     function (`queryWaitingOnViewer`): the same scan, the same decider functions (./deciders.ts,
//     ./decidable.ts) the decision re-checks with. A request the bell says is waiting on you is one
//     the inbox lists under that tab, never a second opinion.
//   · A DECISION ON YOUR REQUEST — a plan approval or an access change you asked for (an agent acting
//     for you counts: `requester_user_id` is the person the credential acts for) that SOMEONE ELSE
//     approved or denied in the last `BELL_DECIDED_DAYS` days. Your own decision on your own request
//     is not news to you, and a request that merely expired was decided by nobody.
//
// Visibility is the inbox's: plan approvals in the projects the viewer may view, access changes only
// for a viewer who may see access changes at all. Teammates' requests and decisions are not here —
// the inbox's other tabs hold them.

import { and, desc, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import type { Tx } from "@/lib/db";
import { applyApprovals } from "@/lib/db/schema";
import { queryWaitingOnViewer } from "@/lib/queries/approvals-inbox";
import { scopeConditions, selectApprovalItems } from "@/lib/queries/approvals";
import { mayViewAccessChanges } from "./access-change/decide";
import { listDecidedAccessChangesFor } from "./access-change/read";
import { MAX_APPROVAL_TTL_MINUTES } from "./context";
import type { ApprovalOperation } from "./types";

/** At most this many waiting requests ride in the bell; the rest are one link away, in the inbox. */
const BELL_WAITING_LIMIT = 5;
/** At most this many decisions on the viewer's requests ride in the bell. */
const BELL_DECIDED_LIMIT = 5;
/** How far back a decision on the viewer's request is still news. */
const BELL_DECIDED_DAYS = 7;

/** One approval entry in the bell. */
export interface BellApprovalEntry {
	/** What the read-state remembers: `waiting:<id>` or `decided:<id>`, so a decision is news again. */
	key: string;
	/** A plan approval, or an access change. */
	kind: "approval" | "access";
	id: string;
	/** Waiting on the viewer, or a decision on the viewer's request. */
	reason: "waiting" | "decided";
	/** A plan approval's operation; null for an access change. */
	operation: ApprovalOperation | null;
	/** An access change's one-line summary, written by the server; null for a plan approval. */
	summary: string | null;
	/** The plan approval's project and environment; null for an access change (and the env for a project delete). */
	project_name: string | null;
	environment_name: string | null;
	/** On a decision: which way it went. Null while waiting. */
	decision: "approved" | "denied" | null;
	/** Waiting: who asked. Decided: who decided. Null when the person's name is unknown. */
	person_name: string | null;
	/** The requesting credential's name (an agent or a token), for a waiting row whose person is unknown. */
	credential_name: string | null;
	/** ISO time. Waiting: when the request expires. Decided: when it was decided. */
	at: string;
	/**
	 * ISO time the bell measures "new" by against the person's read mark: when the request was made
	 * (waiting) or decided (decided). Waiting's `at` is its expiry, which says nothing about whether
	 * the person has seen it.
	 */
	news_at: string;
}

/** The bell's approvals read. */
export interface ApprovalBell {
	/** Waiting entries first (soonest expiry first), then decisions (newest first). */
	entries: BellApprovalEntry[];
	/** More requests wait on the viewer than the bell shows. */
	waitingMore: boolean;
}

/**
 * The bell's approval entries for `actor`: what waits on them, and the recent decisions others made on
 * their requests. `projectIds` are the projects the actor may view (the caller asked the PDP), and `tx`
 * is a transaction in the actor's tenancy scope.
 */
export async function readApprovalBell(
	tx: Tx,
	actor: Actor,
	projectIds: readonly string[],
	now: Date = new Date(),
): Promise<ApprovalBell> {
	const since = new Date(now.getTime() - BELL_DECIDED_DAYS * 24 * 60 * 60 * 1000);
	// The longest a plan approval can wait for its decision (the org window's ceiling). Read here, not
	// at module load: a test that mocks ./context without this export must still be able to import us.
	const planDecisionWindowMs = MAX_APPROVAL_TTL_MINUTES * 60 * 1000;
	const [waiting, plans, access] = await Promise.all([
		queryWaitingOnViewer(tx, actor, projectIds, BELL_WAITING_LIMIT, now),
		projectIds.length
			? selectApprovalItems(
					tx,
					actor.orgId,
					and(
						...scopeConditions(actor.orgId, projectIds),
						// A request is decided inside its window, so the org index's created_at range bounds the read.
						gt(applyApprovals.created_at, new Date(since.getTime() - planDecisionWindowMs)),
						eq(applyApprovals.requester_user_id, actor.userId),
						inArray(applyApprovals.status, ["approved", "consumed", "rejected"]),
						isNotNull(applyApprovals.approver_user_id),
						ne(applyApprovals.approver_user_id, actor.userId),
						gt(applyApprovals.decided_at, since),
					),
					[desc(applyApprovals.decided_at), desc(applyApprovals.id)],
					BELL_DECIDED_LIMIT,
					now,
				)
			: Promise.resolve([]),
		mayViewAccessChanges(actor).then((may) =>
			may ? listDecidedAccessChangesFor(tx, actor.orgId, actor.userId, since, BELL_DECIDED_LIMIT, now) : [],
		),
	]);

	const waitingEntries = waiting.rows.map(
		(row): BellApprovalEntry =>
			row.kind === "approval"
				? {
						key: `waiting:${row.id}`,
						kind: "approval",
						id: row.id,
						reason: "waiting",
						operation: row.operation,
						summary: null,
						project_name: row.project_name,
						environment_name: row.environment_name,
						decision: null,
						person_name: row.requester_name,
						credential_name: row.requester_credential_name,
						at: row.expires_at,
						news_at: row.created_at,
					}
				: {
						key: `waiting:${row.id}`,
						kind: "access",
						id: row.id,
						reason: "waiting",
						operation: null,
						summary: row.summary,
						project_name: null,
						environment_name: null,
						decision: null,
						person_name: row.requester_name,
						credential_name: row.requester_credential_name,
						at: row.expires_at,
						news_at: row.created_at,
					},
	);

	const decided: BellApprovalEntry[] = [
		...plans.flatMap((a): BellApprovalEntry[] =>
			a.decided_at
				? [
						{
							key: `decided:${a.id}`,
							kind: "approval",
							id: a.id,
							reason: "decided",
							operation: a.operation,
							summary: null,
							project_name: a.project_name,
							environment_name: a.environment_name,
							// The effective status may read `expired` or `consumed` for an approval: only a denial reads `rejected`.
							decision: a.status === "rejected" ? "denied" : "approved",
							person_name: a.approver_name,
							credential_name: null,
							at: a.decided_at,
							news_at: a.decided_at,
						},
					]
				: [],
		),
		...access.flatMap((c): BellApprovalEntry[] =>
			c.decided_at
				? [
						{
							key: `decided:${c.id}`,
							kind: "access",
							id: c.id,
							reason: "decided",
							operation: null,
							summary: c.summary,
							project_name: null,
							environment_name: null,
							decision: c.status === "rejected" ? "denied" : "approved",
							person_name: c.approver_name,
							credential_name: null,
							at: c.decided_at,
							news_at: c.decided_at,
						},
					]
				: [],
		),
	]
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
		.slice(0, BELL_DECIDED_LIMIT);

	return { entries: [...waitingEntries, ...decided], waitingMore: waiting.more };
}
