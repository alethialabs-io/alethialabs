// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE Pro order a Stripe Checkout sells, and the modal quotes, computed in one place so the two cannot
// disagree: how many seats it bills, and whether it starts with a free month. The Start Pro modal's
// "Pay now" card quotes `seats × unit` and says checkout opens next; the checkout session is built
// from the same order, so a person who chose to pay now is charged today, for those seats.
//
// The card-less "30 days free" trial is a separate purchase (`startProTrial`) and never comes here.

/** How a Pro Checkout starts: charged today, or with a free first month on the card. */
export type ProStart = "pay-now" | "first-month-free";

/** The free first month a `first-month-free` Checkout carries, in days. */
export const PRO_FIRST_MONTH_FREE_DAYS = 30;

/** What a Pro Checkout bills: its seat quantity and its free days (null: charged today). */
export interface ProOrder {
	/** The seat quantity: the org's billable seats, at least one (the buyer is a seat). */
	seats: number;
	/** The free days before the first charge; null when the first month is charged today. */
	trialDays: number | null;
}

/**
 * The seats a Pro purchase bills for an org with `billableSeats` billable members
 * (`countBillableSeats`): never fewer than one, because the buyer holds a seat.
 */
export function proOrderSeats(billableSeats: number): number {
	return Math.max(1, Math.floor(billableSeats));
}

/** The Pro order for an org with `billableSeats` billable members, started as `start` says. */
export function proOrder(billableSeats: number, start: ProStart): ProOrder {
	return {
		seats: proOrderSeats(billableSeats),
		trialDays: start === "pay-now" ? null : PRO_FIRST_MONTH_FREE_DAYS,
	};
}
