// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SUPPORT-CASE state machine (`support_cases.status`, enum `support_case_status`) in the shared
// table shape (./table.ts).
//
// `@repo/support/status` declares the machine as an ADJACENCY list (`TRANSITIONS`: from → the states
// it may move to) plus two reply rules. That is enforced at every write (`assertTransition`), but it
// has no events: nothing names WHY a case moved. This table names them — the same moves, one event
// per reason a case changes status — so the support machine can be generated, model-tested and
// census-checked like every other declared machine.
//
// The two must agree exactly, and the agreement is a test, not a promise: the model test
// (tests/exercise/state/invariants-support.test.ts) checks that the (from, to) pairs of these events
// are precisely the pairs `TRANSITIONS` allows, and that `nextStatusAfterCustomerReply` /
// `nextStatusAfterStaffReply` are the `customerReply` / `staffReply` events. An adjacency edit in the
// package that this table does not follow (or the reverse) fails it.

import type { SupportCaseStatus } from "@repo/support/enums";
import { supportCaseStatus } from "@repo/support/enums";
import { defineMachine, type StateMachine, type TransitionTable } from "./table";

/** Why a support case changes status. */
export type SupportCaseEvent =
	| "customerReply"
	| "staffReply"
	| "awaitSupport"
	| "resolve"
	| "reopen"
	| "close";

/**
 * The events. Self-moves are in the from-sets where `TRANSITIONS` allows them: an idempotent re-write
 * of the same status passes `assertTransition`, so the table must accept it too.
 */
export const SUPPORT_CASE_EVENTS = {
	// The CUSTOMER replies: a case waiting on them, or settled, goes back to Alethia.
	customerReply: { from: ["pending_customer", "resolved", "closed"], to: "pending_support" },
	// A STAFF public reply puts the ball in the customer's court, from any state.
	staffReply: { from: ["open", "pending_support", "pending_customer", "resolved", "closed"], to: "pending_customer" },
	// Staff mark it as waiting on Alethia.
	awaitSupport: { from: ["open", "pending_support", "pending_customer", "resolved", "closed"], to: "pending_support" },
	// Resolved — never straight from closed (a closed case is reopened first).
	resolve: { from: ["open", "pending_support", "pending_customer", "resolved"], to: "resolved" },
	// Back to open — only from open itself or a settled case.
	reopen: { from: ["open", "resolved", "closed"], to: "open" },
	close: { from: ["open", "pending_support", "pending_customer", "resolved", "closed"], to: "closed" },
} satisfies TransitionTable<SupportCaseStatus, SupportCaseEvent>;

/**
 * The support-case machine. It has no terminal state: a closed case reopens on a reply, which is
 * the product's rule, not an omission.
 */
export const SUPPORT_CASE_MACHINE: StateMachine<SupportCaseStatus, SupportCaseEvent> = defineMachine({
	name: "support case",
	states: supportCaseStatus.enumValues,
	initial: ["open"],
	terminal: [],
	table: SUPPORT_CASE_EVENTS,
});
