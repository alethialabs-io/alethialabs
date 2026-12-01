// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A hosted Checkout whose buyer moved country (Stripe-direct, S3 follow-up).
//
// THE GAP. With Stripe Tax on, a hosted Checkout session REQUIRES a billing address and writes it back
// to the customer (`customer_update.address: "auto"`, stripe-tax.ts `checkoutTaxParams`). Stripe Tax
// places the sale by THAT address. But every rule before it — the paid-conversion gate's market cell,
// the commerce order's address snapshot, the фактура's VAT treatment, the EUR pin for an EU consumer —
// was decided on the country the payer DECLARED. A buyer who declared Switzerland (a business, no VAT)
// and typed a German address into Checkout was sold under one set of rules and taxed under another.
//
// THE RULE. On `checkout.session.completed` — the first event that carries the address the buyer
// actually entered (`customer_details.address`) — a session that ran with automatic tax and whose
// address country differs from the org's declared `billing_country` is NOT GRANTED:
//
//   1. the subscription is not synced from this event (no entitlement from the session);
//   2. the subscription is cancelled at once, stamped `CHECKOUT_COUNTRY_MISMATCH_STAMP`, so the
//      subscription events that follow sync it as ended. A Pro checkout starts with the 30-day trial,
//      so nothing has been charged; a plan with no trial (Enterprise) may have been, and its refund is
//      left to the operator (the alert says so) rather than automated here;
//   3. the platform operator is alerted (operator-alert.ts), naming the org, both countries and the
//      session — the same alert billing raises for every finding that needs a person.
//
// The customer is told by the ordinary cancellation email (the stamp is not one of the close-out
// stamps that silence it). The declaration is the authority: the person can correct it, or check out
// again with the declared address.
//
// A session that ran WITHOUT automatic tax is not checked: no tax was placed by its address, and with
// Stripe Tax off Checkout does not require one (a card's own country may appear there and mean
// nothing). A session with no organization (the create-a-team flow does not use hosted Checkout) or no
// address is not checked either.

import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { alertOperator, type OperatorAlert } from "@/lib/billing/operator-alert";
import { getServiceDb } from "@/lib/db";
import { organizationBilling } from "@/lib/db/schema";

/** The cancellation comment of a subscription cancelled for a country mismatch. */
export const CHECKOUT_COUNTRY_MISMATCH_STAMP = "alethia:checkout_country_mismatch";

/** The two countries that disagreed. */
export interface CheckoutCountryMismatch {
	/** The org's declared billing country. */
	readonly declared: string;
	/** The billing address country the buyer entered in Checkout. */
	readonly checkout: string;
}

/** The session fields the check reads. */
export type CheckedSession = Pick<Stripe.Checkout.Session, "id" | "automatic_tax" | "customer_details"> & {
	readonly amount_total?: number | null;
	readonly currency?: string | null;
	readonly payment_status?: Stripe.Checkout.Session.PaymentStatus;
};

/** An ISO country code as upper-case alpha-2, or null. */
function iso(country: string | null | undefined): string | null {
	const code = country?.trim().toUpperCase() ?? "";
	return /^[A-Z]{2}$/.test(code) ? code : null;
}

/**
 * The mismatch between the country the org declared and the billing country the buyer entered in the
 * session, or null when they agree — or when there is nothing to compare: a session without automatic
 * tax, no address country on the session, or no declared country.
 */
export function checkoutCountryMismatch(
	session: CheckedSession,
	declaredCountry: string | null | undefined,
): CheckoutCountryMismatch | null {
	if (!session.automatic_tax?.enabled) return null;
	const checkout = iso(session.customer_details?.address?.country);
	const declared = iso(declaredCountry);
	if (checkout === null || declared === null || checkout === declared) return null;
	return { declared, checkout };
}

/** What `refuseMismatchedCheckout` needs from the world; the live defaults unless a test injects them. */
export interface CheckoutCountryDeps {
	readonly declaredCountry: (orgId: string) => Promise<string | null>;
	readonly subscriptions: {
		retrieve(id: string): Promise<Pick<Stripe.Subscription, "id" | "status">>;
		cancel(id: string, params: { cancellation_details: { comment: string } }): Promise<unknown>;
	};
	readonly alert: (alert: OperatorAlert) => Promise<boolean>;
}

/** The org's declared billing country, as the gate read it. */
async function declaredCountryOf(orgId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ billingCountry: organizationBilling.billingCountry })
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.limit(1);
	return row?.billingCountry ?? null;
}

/** The live dependencies over `stripe`. */
export function liveCheckoutCountryDeps(stripe: Stripe): CheckoutCountryDeps {
	return {
		declaredCountry: declaredCountryOf,
		subscriptions: {
			retrieve: (id) => stripe.subscriptions.retrieve(id),
			cancel: (id, params) => stripe.subscriptions.cancel(id, params),
		},
		alert: alertOperator,
	};
}

/** The money a session took, in words for the operator, or null when it took none. */
function chargeOf(session: CheckedSession): string | null {
	if (session.payment_status !== "paid" || !session.amount_total) return null;
	return `${session.amount_total} ${(session.currency ?? "").toUpperCase()} (minor units)`;
}

/**
 * Applies THE RULE (see the header) to a completed session of `orgId` that started `subscriptionId`.
 * Returns true when the session was refused — the caller then must not grant from it — and false when
 * the countries agree (or there is nothing to compare). Idempotent: a redelivered event finds the
 * subscription already cancelled and only re-raises the alert, which the alert rules throttle per
 * subscription. A failed cancel throws, so Stripe redelivers the event.
 */
export async function refuseMismatchedCheckout(
	input: { readonly session: CheckedSession; readonly orgId: string; readonly subscriptionId: string },
	deps: CheckoutCountryDeps,
): Promise<boolean> {
	if (!input.session.automatic_tax?.enabled) return false;
	const mismatch = checkoutCountryMismatch(input.session, await deps.declaredCountry(input.orgId));
	if (!mismatch) return false;
	const sub = await deps.subscriptions.retrieve(input.subscriptionId);
	if (sub.status !== "canceled" && sub.status !== "incomplete_expired") {
		await deps.subscriptions.cancel(sub.id, {
			cancellation_details: { comment: CHECKOUT_COUNTRY_MISMATCH_STAMP },
		});
	}
	const charge = chargeOf(input.session);
	await deps.alert({
		title: "Checkout billing country differs from the declared country",
		subject: { type: "stripe_subscription", id: input.subscriptionId },
		summary:
			`Checkout session ${input.session.id} for organization ${input.orgId} was completed with a billing ` +
			`address in ${mismatch.checkout}, but the organization declared ${mismatch.declared}. Stripe Tax ` +
			`placed the sale by the Checkout address, so subscription ${input.subscriptionId} was not granted ` +
			"and has been cancelled. " +
			(charge
				? `The session took a payment of ${charge}: refund it, and check the фактура issued for it.`
				: "No payment was taken."),
	});
	return true;
}
