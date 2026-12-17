// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The PROMOTION state machine (`environment_promotions.status`, enum `promotion_status`) in the shared
// table shape (./table.ts). PX-L5c (#9389), ruling D6.
//
// Until this table the machine was implicit: the union of the places that wrote the column — the
// promote, reject and cancel actions (app/server/actions/promotions.ts) and the service-role lifecycle
// (lib/promotions/lifecycle.ts). Most of those writes were guarded by the promotion's id alone, so any
// of them could move a promotion out of a state it had already left: a DEPLOY success marked a
// CANCELLED promotion SUCCEEDED, a cancel or a reject could overwrite a SUCCEEDED one, and a late gate
// evaluation could re-block or re-deploy one that had ended.
//
// Every write now goes through `transitionPromotion` (lib/promotions/transition.ts), which takes an
// EVENT of this table and writes `to` only where the row is still in `from` — the same compare-and-set
// `transitionEnv` is for the environment. What holds the code to the table:
//
//   * the write-site census (scripts/exercise/state-census.mjs, DECLARED) reads every write of the
//     column and fails one that is not a `transitionPromotion` call naming an event, an insert of
//     PENDING_PLAN, or the entry point itself;
//   * `PROMOTION_EVENT_WRITERS` below names the function that fires each event, and the pure model
//     test (tests/exercise/state/promotion-model.test.ts) holds it to the census in both directions;
//   * the database tier (tests/integration/exercise-state-promotion.test.ts) races the real writes.
//
// APPROVED is in the enum, in `IN_FLIGHT` and in the one-active-per-target index, and NOTHING writes it
// (the census finds no site): the gate evaluation moves a promotion straight from PENDING_APPROVAL to
// DEPLOYING. It is declared unwritten rather than given an event nobody fires — a state the machine
// cannot reach would fail `machineProblems`, and an invented event would be a table that disagrees
// with the code. The model test fails the day a write of APPROVED appears.

import { type PromotionStatus, promotionStatus } from "@/lib/db/schema/enums";
import { defineMachine, type StateMachine, type TransitionTable } from "./table";

/** Why a promotion changes status. */
export type PromotionEvent =
	| "planRefused"
	| "park"
	| "block"
	| "deploy"
	| "deploySucceeded"
	| "jobFailed"
	| "jobCancelled"
	| "reject"
	| "cancel";

/** The states of the enum that no code path writes (see the file header). */
export const PROMOTION_UNWRITTEN = ["APPROVED"] as const satisfies readonly PromotionStatus[];

/** The events. */
export const PROMOTION_EVENTS = {
	// promote: the PLAN the promotion asked for was refused, so the promotion stops before it began and
	// releases the target's one-in-flight slot.
	planRefused: { from: ["PENDING_PLAN"], to: "FAILED" },
	// applyGateDecision: the gates need approvals. From PENDING_APPROVAL too: an approval that did not
	// complete the quorum re-parks it (a self-move).
	park: { from: ["PENDING_PLAN", "PENDING_APPROVAL"], to: "PENDING_APPROVAL" },
	// applyGateDecision: a hard gate failed, the plan has no recorded digest, or the cloud is not offered.
	block: { from: ["PENDING_PLAN", "PENDING_APPROVAL"], to: "BLOCKED" },
	// applyGateDecision: every gate passed and the DEPLOY job was enqueued.
	deploy: { from: ["PENDING_PLAN", "PENDING_APPROVAL"], to: "DEPLOYING" },
	// finalizePromotionOnDeploy: the DEPLOY job succeeded.
	deploySucceeded: { from: ["DEPLOYING"], to: "SUCCEEDED" },
	// settlePromotionForJob: the promotion's PLAN or DEPLOY job failed — the runner reported it, the claim
	// refused it, or the stale-job sweep failed it terminally (#9492).
	jobFailed: { from: ["PENDING_PLAN", "PENDING_APPROVAL", "DEPLOYING"], to: "FAILED" },
	// settlePromotionForJob: the promotion's PLAN or DEPLOY job was cancelled — by a person (Jobs page,
	// `alethia job cancel`) or reported CANCELLED by its runner. Before #9492 nothing fired this, and the
	// promotion stayed in flight holding its target's slot.
	jobCancelled: { from: ["PENDING_PLAN", "PENDING_APPROVAL", "DEPLOYING"], to: "CANCELLED" },
	// reject: an approver turns it down while it waits for approval.
	reject: { from: ["PENDING_APPROVAL"], to: "CANCELLED" },
	// cancel: a person stops a promotion that has not ended.
	cancel: { from: ["PENDING_PLAN", "PENDING_APPROVAL", "DEPLOYING"], to: "CANCELLED" },
} as const satisfies TransitionTable<PromotionStatus, PromotionEvent>;

/**
 * The states no event leaves. BLOCKED is one: nothing moves a blocked promotion on (cancel refuses
 * it), and the one-active-per-target index does not count it, so a new promotion is the way forward.
 */
export const PROMOTION_TERMINAL = ["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"] as const satisfies readonly PromotionStatus[];

/** The written states: the enum, less the states nothing writes. */
const WRITTEN_STATES: readonly PromotionStatus[] = promotionStatus.enumValues.filter(
	(s) => !PROMOTION_UNWRITTEN.some((u) => u === s),
);

/** The promotion machine. A promotion is inserted PENDING_PLAN and ends in one of four terminal states. */
export const PROMOTION_MACHINE: StateMachine<PromotionStatus, PromotionEvent> = defineMachine({
	name: "promotion (environment_promotions.status)",
	states: WRITTEN_STATES,
	initial: ["PENDING_PLAN"],
	terminal: PROMOTION_TERMINAL,
	table: PROMOTION_EVENTS,
});

/** The events a gate evaluation chooses between (`applyGateDecision`); they share one from-set. */
export const PROMOTION_GATE_EVENTS = ["park", "block", "deploy"] as const satisfies readonly PromotionEvent[];

/**
 * The function that fires each event through `transitionPromotion`, by the name the census gives its
 * call site. The model test holds this to the census in both directions.
 */
export const PROMOTION_EVENT_WRITERS = {
	planRefused: ["promote"],
	park: ["applyGateDecision"],
	block: ["applyGateDecision"],
	deploy: ["applyGateDecision"],
	deploySucceeded: ["finalizePromotionOnDeploy"],
	jobFailed: ["settlePromotionForJob"],
	jobCancelled: ["settlePromotionForJob"],
	reject: ["reject"],
	cancel: ["cancel"],
} as const satisfies { readonly [K in PromotionEvent]: readonly string[] };

/** Whether `status` is a state `event` may fire from. */
export function promotionEventAllowed(event: PromotionEvent, status: PromotionStatus): boolean {
	const from: readonly PromotionStatus[] = PROMOTION_EVENTS[event].from;
	return from.includes(status);
}
