// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The APPLY-APPROVAL state machine (`apply_approvals.status`, enum `apply_approval_status`) in the
// shared table shape (./table.ts). PX-L5d (#9390), ruling D6.
//
// An approval is what lets a credential that is not a person at the console queue an apply or a
// destroy (spec §4.3): a person decides it against a plan digest, and the queue gate consumes it, once,
// in the transaction that inserts the job. Until this table the machine was implicit: the union of the
// guarded drizzle updates in lib/approvals/*, lib/deletion/*-request.ts and lib/git/sync/approval.ts.
// This table names each of those moves as an event. What holds the code to it:
//
//   * the write-site census (scripts/exercise/state-census.mjs, DECLARED) reads every write of the
//     column and fails a write whose from → to is no event here, or one that names an event's `to`
//     without the same event's `from` in its guard;
//   * `APPLY_APPROVAL_EVENT_WRITERS` below names the function that performs each event, and the pure
//     model test (tests/exercise/state/apply-approval-model.test.ts) holds it to the census both ways;
//   * the database tier (tests/integration/exercise-state-approval.test.ts) drives the real decide and
//     gate code under 16 concurrent actors and checks each observed move against this table (I4).
//
// The table governs `apply_approvals.status` only. `agent_tool_calls.approval_status` shares the enum
// but is a record of what the approval was when a tool call was logged, not a machine.

import { applyApprovalStatus } from "@/lib/db/schema/enums";
import { defineMachine, type StateMachine, step, type TransitionTable } from "./table";

/** A value of `apply_approval_status`, as the schema's enum types `apply_approvals.status`. */
export type ApplyApprovalStatus = (typeof applyApprovalStatus.enumValues)[number];

/** Why an approval changes status. An approval is inserted `pending` (the column default). */
export type ApplyApprovalEvent = "approve" | "reject" | "expire" | "supersede" | "consume";

/**
 * The events. There are no self-moves: every write of the column is a compare-and-set on a live
 * status, so a second identical write finds nothing to update and the caller is told so.
 */
export const APPLY_APPROVAL_EVENTS = {
	// A person decides: decide.ts (signed in, fresh session, the PDP verb, the org's policy read again),
	// or a pull request's merge by a person the policy accepts (lib/git/sync/approval.ts).
	approve: { from: ["pending"], to: "approved" },
	reject: { from: ["pending"], to: "rejected" },
	// A live approval past its expiry no longer holds anything: not the idempotency slot, not the right
	// to queue a job.
	expire: { from: ["pending", "approved"], to: "expired" },
	// A live approval whose binding moved (a newer plan, a run since the plan, a changed project) is void.
	supersede: { from: ["pending", "approved"], to: "superseded" },
	// The queue gate uses an approved approval once, in the transaction that inserts the job it covers.
	consume: { from: ["approved"], to: "consumed" },
} as const satisfies TransitionTable<ApplyApprovalStatus, ApplyApprovalEvent>;

/** The states no event leaves. */
export const APPLY_APPROVAL_TERMINAL = ["rejected", "expired", "superseded", "consumed"] as const satisfies readonly ApplyApprovalStatus[];

/**
 * The LIVE states: the ones that hold a request's idempotency slot (`uq_apply_approvals_live_request`
 * and `uq_apply_approvals_live_project_delete` index exactly these) and that expiry and supersession
 * can still void.
 */
export const APPLY_APPROVAL_LIVE = ["pending", "approved"] as const satisfies readonly ApplyApprovalStatus[];

/** The apply-approval machine. */
export const APPLY_APPROVAL_MACHINE: StateMachine<ApplyApprovalStatus, ApplyApprovalEvent> = defineMachine({
	name: "apply approval (apply_approvals.status)",
	states: applyApprovalStatus.enumValues,
	initial: ["pending"],
	terminal: APPLY_APPROVAL_TERMINAL,
	table: APPLY_APPROVAL_EVENTS,
});

/**
 * The function that performs each event, by the name the census gives its write site
 * (`file › function`). The model test holds this to the census in both directions. The deletion
 * requests (lib/deletion/*-request.ts) are adopted into the table by #6927; until then they are named
 * here because their writes already are these events.
 */
export const APPLY_APPROVAL_EVENT_WRITERS = {
	approve: ["decideApproval", "requestMergeApproval"],
	reject: ["decideApproval"],
	expire: [
		"requestApproval",
		"markVoid",
		"deleteUnderApproval",
		"releaseUnderApproval",
		"voidRequestsOfDisconnectedAgent",
		"sweepExpiredApprovals",
	],
	supersede: ["requestApproval", "markVoid", "deleteUnderApproval", "releaseUnderApproval", "voidMergeApproval"],
	consume: ["consumeApproval", "consumeAndDelete", "consumeAndRelease"],
} as const satisfies { readonly [K in ApplyApprovalEvent]: readonly string[] };

/** Whether `status` is live (pending or approved). */
export function isLiveApproval(status: ApplyApprovalStatus): boolean {
	return APPLY_APPROVAL_LIVE.some((s) => s === status);
}

/**
 * The status `status` reads as once `event` is known to have happened to it, though nothing has
 * written it yet: the event's target when the table lets it fire from `status`, else `status` itself.
 * What read.ts shows for a live row past its expiry (`expire`) or whose binding moved (`supersede`), so
 * the API never reports a status the writers could not have written.
 */
export function settledApprovalStatus(status: ApplyApprovalStatus, event: ApplyApprovalEvent): ApplyApprovalStatus {
	const r = step(APPLY_APPROVAL_MACHINE, status, event);
	return r.ok ? r.to : status;
}
