// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the Billing page's own plan card shows (org-settings design 2026-12-31, billing Δ1–Δ3, Δ8).
// Pure, so every state the card can be in is decided — and tested — without rendering the page.
//
// The card is one of four kinds:
//   · `hobby`               the free baseline: name, tagline, and the one way forward (Start Pro, or
//                           the sentence that says when Pro goes on sale);
//   · `granted_enterprise`  Enterprise written onto the org with no contract and no subscription (Δ1):
//                           it says what the org has, and offers "Change to a paid plan";
//   · `paid`                a live subscription: one figure, and the Seats / period / AI rows (Δ3);
//   · `gift`                a gift or guest pass holds the plan (#8004); the gift parts draw it.
//
// The foot is decided once, here, so the label and the click cannot disagree, and a viewer without
// the billing permission gets no foot at all (Δ8: the notice above the card says why).

import type { EnterpriseLayout } from "@/components/enterprise/enterprise-billing";
import type { BillingSummary } from "@/lib/rpc/procedures/billing";

/** Which plan card the page draws in its own card shell. */
export type PlanCardKind = "hobby" | "granted_enterprise" | "paid" | "gift";

/** What the card's foot offers. */
export type PlanFoot =
	| { kind: "none" }
	/** A gift holds the plan: Keep Pro. */
	| { kind: "keep_pro" }
	/** A subscription exists: Cancel plan, or Resume plan once it is set to cancel. */
	| { kind: "lifecycle"; resume: boolean }
	/** Hobby while Pro is on sale (or the answer is not in yet): Start Pro. */
	| { kind: "start_pro" }
	/** Hobby while nothing is on sale: one sentence, no button (Δ2). */
	| { kind: "not_on_sale" }
	/** The sale answer is still in flight: the button's place is held, so nothing moves when it lands. */
	| { kind: "pending" }
	/** Granted Enterprise: Change to a paid plan (Δ1). */
	| { kind: "change_to_paid" };

/**
 * The server's `billing.salesOpen` answer as the card reads it: in flight, open, closed, or
 * `unknown` when the read failed.
 */
export type SalesAnswer = "pending" | "open" | "closed" | "unknown";

/** The third row of a paid card: what happens at the period end, by the subscription's state (Δ3). */
export type PeriodRow =
	| { kind: "next_charge"; date: string }
	/** Active, but no amount to state (a price that could not be read, or nothing to charge). */
	| { kind: "renews"; date: string }
	| { kind: "free_until"; date: string }
	| { kind: "ends"; date: string }
	| { kind: "none" };

/** The summary fields the card's decisions read. */
type CardSummary = Pick<
	BillingSummary,
	"plan" | "state" | "cancelAtPeriodEnd" | "canManageBilling" | "currentPeriodEnd" | "subscribed"
>;

/** A plan state in which a subscription would be live (renewing, in trial, set to cancel, or owing). */
function liveState(state: BillingSummary["state"]): boolean {
	return state === "active" || state === "trialing" || state === "canceling" || state === "past_due";
}

/**
 * A provider subscription backs the plan and is live: there is a period, and Cancel or Resume. The
 * STATE alone is not enough — an off-provider grant is written `active` (that is what puts its plan
 * in force, `planStanding`), and the seeded demo organization read as a paid subscription with
 * "Cancel plan" and nothing behind it.
 */
function hasSubscription(summary: Pick<BillingSummary, "state" | "subscribed">): boolean {
	return summary.subscribed && liveState(summary.state);
}

/**
 * Granted Enterprise (Δ1): the billing row says Enterprise, no subscription is behind it, and the
 * Enterprise read has answered with no standing that draws its own card or section (no contract, no
 * pilot, nothing scheduled). Until that read answers — or if it fails — the card is the plain one, as
 * it always was: the Enterprise parts are additions, never in the way of billing.
 */
export function isGrantedEnterprise(summary: CardSummary, layout: EnterpriseLayout | null): boolean {
	return (
		summary.plan === "enterprise" &&
		!summary.subscribed &&
		layout !== null &&
		layout.planCard === "default" &&
		layout.section === null &&
		layout.alert === null
	);
}

/** The kind of card, for an org whose plan card is the page's own (not the contract or pilot card). */
export function planCardKind(summary: CardSummary, layout: EnterpriseLayout | null, gift: boolean): PlanCardKind {
	if (gift) return "gift";
	if (isGrantedEnterprise(summary, layout)) return "granted_enterprise";
	// Hobby only when it IS Hobby; any other plan keeps its name and the paid card — with a
	// subscription, or as a grant or card-less trial without one (the foot then offers nothing to
	// cancel).
	return summary.plan === "community" ? "hobby" : "paid";
}

/**
 * The card's foot. `sales` is the server's `billing.salesOpen` answer. Like the upgrade sheet, a
 * failed read falls through to the button, because the purchase path behind it still refuses a
 * closed market — failing open costs a sentence, never a sale.
 */
export function planFoot(summary: CardSummary, kind: PlanCardKind, sales: SalesAnswer): PlanFoot {
	if (!summary.canManageBilling) return { kind: "none" };
	if (kind === "gift") return { kind: "keep_pro" };
	if (hasSubscription(summary)) return { kind: "lifecycle", resume: summary.cancelAtPeriodEnd };
	if (kind === "granted_enterprise") return { kind: "change_to_paid" };
	// A paid plan with no subscription (a grant, or a card-less trial whose card goes in Payment
	// methods) has nothing to cancel and nothing to start.
	if (kind === "paid") return { kind: "none" };
	if (sales === "closed") return { kind: "not_on_sale" };
	if (sales === "pending") return { kind: "pending" };
	return { kind: "start_pro" };
}

/**
 * The period row (Δ3): Next charge while it renews, Free until during the trial, Ends once it is set
 * to cancel. An active plan with no amount to state still says when it renews, as the card always did. Past due has no row: the notice under the card says what happened and what to do, and
 * no next charge is scheduled while a payment is due.
 */
export function periodRow(summary: CardSummary, chargesSomething: boolean): PeriodRow {
	const date = summary.currentPeriodEnd;
	if (!date) return { kind: "none" };
	// A card-less trial has no subscription and still ends: "Free until" is its one fact.
	if (summary.state === "trialing" && !summary.cancelAtPeriodEnd) return { kind: "free_until", date };
	// Without a subscription nothing renews or charges: a grant with an end date simply ENDS then
	// (`isManualGrantExpired` lapses it to Hobby), and one with no end date has no row.
	if (!summary.subscribed) return summary.state === "active" ? { kind: "ends", date } : { kind: "none" };
	if (summary.state === "canceling" || (summary.cancelAtPeriodEnd && summary.state !== "past_due")) {
		return { kind: "ends", date };
	}
	if (summary.state === "trialing") return { kind: "free_until", date };
	if (summary.state === "active") return chargesSomething ? { kind: "next_charge", date } : { kind: "renews", date };
	return { kind: "none" };
}
