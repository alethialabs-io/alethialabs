// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the create-a-team purchase tells the customer about its earlier checkouts (ADR 0002 §5.5, S8).
//
// One message per SET: the purchase reads every payment hold of its user and every subscription its
// sweep kept, and each one present contributes its clause once. A clause is chosen by the hold's
// state AND by `last_pay`, the payment the last observation saw, so a hold whose bank debit is under
// way never reads "try again in a few minutes". Every clause is true for what was read (I8):
//   - "we have raised an alert" appears only when every `needs_operator` hold behind it alerted a
//     channel IN ITS CURRENT STATE ENTRY (`alerted_at` is written only when the alert returned true, and
//     only an `alerted_at` at or after `state_since` belongs to this entry — the sweeper's own rule);
//   - "refunded" appears only for a hold released `refunded` or `already_refunded`, which the machine
//     writes only once every covering refund reads `succeeded`;
//   - "you won't be charged twice / again" appears nowhere (C32): nothing proves it.
//
// Holds in `refund_pending` do not block (Q10), and a refund released in the last 14 days is appended
// to every response (C26). When nothing blocks, those clauses travel as the `notice` of the purchase
// that mints (C56). The sheet does not show `notice` yet: the slice that owns the sheet will show it
// above the payment form, and only from then is a customer who buys again told of the two-charges
// window before paying. A response that REFUSES never carries "if you buy again now": in a refusal the
// `refund_pending` clause says only that the refund was issued.
//
// Pure: the purchase in app/server/actions/billing.ts reads the rows and this decides the words.

import type { PaymentHoldRow } from "@/lib/db/schema";
import { sentence } from "@/i18n/sentences";

/** How long a released refund keeps its clause on every create-a-team response (§5.5). */
export const REFUND_NOTICE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** The columns of a hold its clause is chosen from. */
export type HoldForCopy = Pick<
	PaymentHoldRow,
	"state" | "state_since" | "last_pay" | "alerted_at" | "release_reason" | "released_at"
>;

/**
 * What the sweep saw on a subscription it KEPT (did not close, because its first payment is not proven
 * unpaid): a payment `in_flight`, an authorisation (`capturable`), a payment that `succeeded`, or none
 * it could prove anything about (`unproven`: no payment, more than one page, or an unreadable one).
 */
export type KeptPayment = "in_flight" | "capturable" | "succeeded" | "unproven";

const UNDER_WAY = sentence("holdUnderWay");
const AUTHORISED = sentence("holdAuthorised");
const JUST_THROUGH = sentence("holdJustThrough");
/** A closing hold with no payment seen, or one whose clause is not this payer's to read (T0h). */
export const NOT_CONFIRMED_CLOSED = sentence("holdNotConfirmedClosed");
const KEPT_UNPROVEN = sentence("holdKeptUnproven");
const INVOICE_PAYABLE = sentence("holdInvoicePayable");
const REFUND_DUE = sentence("holdRefundDue");
/** `refund_pending`, as a refusal reads it: the refund was issued. */
const REFUND_ISSUED = sentence("holdRefundIssued");
/** `refund_pending`, as a minting response reads it: the §3.1 two-charges window, stated (rev 7). */
const REFUND_PENDING = `${REFUND_ISSUED} ${sentence("holdRefundPendingTail")}`;
const NEEDS_OPERATOR = sentence("holdNeedsOperator");
const ALERTED = " " + sentence("alertRaised");
const REFUNDED = sentence("holdRefunded");

/**
 * T0f (§3.3): the hold could not be written, so nothing was voided or cancelled. It promises no block:
 * nothing recorded this refusal.
 */
export const HOLD_NOT_RECORDED = sentence("holdNotRecorded");

/** §5.1: the live check's `subscriptions.list` failed, so the purchase did not mint on a read it did not make. */
export const LIVE_CHECK_FAILED = sentence("liveCheckFailed");

/** A paid create-a-team subscription whose setup this user cannot finish here (linked to someone else's team). */
export const PAID_SETUP_ELSEWHERE = sentence("paidSetupElsewhere");

/** The clause of the payment a closing hold, or a kept subscription, last saw. */
function paymentClause(pay: string | null): string {
	if (pay === "in_flight") return UNDER_WAY;
	if (pay === "capturable") return AUTHORISED;
	if (pay === "succeeded") return JUST_THROUGH;
	return NOT_CONFIRMED_CLOSED;
}

/** Whether the hold's alert reached a channel in its CURRENT state entry (I8; the sweeper's `alerted_at >= state_since`). */
function alertedThisEntry(hold: HoldForCopy): boolean {
	return hold.alerted_at !== null && hold.alerted_at >= hold.state_since;
}

/**
 * The clause of one OPEN hold (§5.5), or null for a released one. `needs_operator` claims an alert
 * only when this hold's alert reached a channel in its current state entry. `refusing` is for a
 * response that refuses: there a `refund_pending` hold says only that its refund was issued.
 */
export function holdClause(hold: HoldForCopy, opts: { refusing?: boolean } = {}): string | null {
	switch (hold.state) {
		case "closing":
		case "cancel_unproven":
			return paymentClause(hold.last_pay);
		case "payment_in_flight":
			return hold.last_pay === "capturable" ? AUTHORISED : UNDER_WAY;
		case "invoice_payable":
			return INVOICE_PAYABLE;
		case "refund_due":
			return REFUND_DUE;
		case "refund_pending":
			return opts.refusing ? REFUND_ISSUED : REFUND_PENDING;
		case "needs_operator":
			return NEEDS_OPERATOR + (alertedThisEntry(hold) ? ALERTED : "");
		case "released":
			return null;
	}
}

/** Whether a hold blocks its payer's next mint (§3.1): every open state but `refund_pending` (Q10). */
function holdBlocks(hold: Pick<PaymentHoldRow, "state">): boolean {
	return hold.state !== "released" && hold.state !== "refund_pending";
}

/** A hold released as refunded within `REFUND_NOTICE_WINDOW_MS` of `now`. */
function refundedRecently(hold: HoldForCopy, now: Date): boolean {
	return (
		hold.state === "released" &&
		(hold.release_reason === "refunded" || hold.release_reason === "already_refunded") &&
		hold.released_at !== null &&
		now.getTime() - hold.released_at.getTime() <= REFUND_NOTICE_WINDOW_MS
	);
}

/** What the composer decided: the refusal when anything blocks, else the notice a mint carries (either may be null). */
export interface NewOrgHoldCopy {
	refusal: string | null;
	notice: string | null;
}

/**
 * THE COMPOSER (§5.5): one message for the set of `holds` (open or released) and `kept` subscriptions
 * this request saw. When any of them blocks, `refusal` carries every clause, the non-blocking ones
 * last; otherwise the non-blocking clauses (`refund_pending`, a refund released in the last 14 days)
 * are the `notice`. Each clause appears once.
 */
export function composeNewOrgHoldCopy(input: {
	holds: readonly HoldForCopy[];
	kept: readonly KeptPayment[];
	now: Date;
}): NewOrgHoldCopy {
	const blocking = new Set<string>();
	for (const hold of input.holds) {
		if (hold.state === "needs_operator" || !holdBlocks(hold)) continue;
		const clause = holdClause(hold);
		if (clause) blocking.add(clause);
	}
	// "We have raised an alert" only when EVERY needs_operator hold alerted in its current entry (I8).
	const operator = input.holds.filter((h) => h.state === "needs_operator");
	if (operator.length > 0) blocking.add(NEEDS_OPERATOR + (operator.every(alertedThisEntry) ? ALERTED : ""));
	for (const pay of input.kept) blocking.add(pay === "unproven" ? KEPT_UNPROVEN : paymentClause(pay));
	// The non-blocking clauses, worded for a refusal when anything blocks.
	const passing = new Set<string>();
	const refusing = blocking.size > 0;
	for (const hold of input.holds) {
		if (hold.state !== "refund_pending") continue;
		const clause = holdClause(hold, { refusing });
		if (clause) passing.add(clause);
	}
	if (input.holds.some((h) => refundedRecently(h, input.now))) passing.add(REFUNDED);

	if (refusing) return { refusal: [...blocking, ...passing].join(" "), notice: null };
	return { refusal: null, notice: passing.size > 0 ? [...passing].join(" ") : null };
}
