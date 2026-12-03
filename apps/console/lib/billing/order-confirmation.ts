// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The consumer's ORDER CONFIRMATION on a durable medium (CRD art. 8(7); ЗЗП), sent when a consumer's
// Stripe subscription order is first PAID.
//
// WHY HERE. The order row (`commerce_order`) is written by the purchase action BEFORE anything is paid
// (lib/billing/paid-order.ts `recordPaidOrder`): at that moment there is a payable intent, not a
// contract the consumer has paid for, and the payment may never happen. The moment the order is paid
// is the subscription's FIRST invoice succeeding, which only the Stripe webhook sees
// (`invoice.payment_succeeded`, lib/billing/webhook-handler.ts). That is where the receipt goes from,
// and this goes from the same place, right beside it.
//
// EXACTLY ONCE PER ORDER, by two facts:
//   · One order is one subscription, and a subscription has exactly ONE invoice whose
//     `billing_reason` is `subscription_create`. Renewals (`subscription_cycle`), seat changes
//     (`subscription_update`) and the rest never send it.
//   · That invoice's `invoice.payment_succeeded` is dispatched once: the route claims every event id
//     in `stripe_webhook_event` and acknowledges an already-done redelivery without re-running it
//     (app/api/webhooks/stripe/route.ts), and a break-glass replay suppresses every email. That is the
//     same guarantee the receipt rides on.
//
// ONLY A CONSUMER ORDER. An organization (B2B) order has no statutory withdrawal right and no art. 8(7)
// duty; it gets its receipt and nothing else.
//
// NOT COVERED HERE: a one-time credit pack (its order row carries no Stripe id to find it by), an order
// opened through a hosted Checkout Session (recorded before Stripe creates its subscription, so its
// `stripe_subscription_id` is null), and an order placed through Paddle (its own webhook,
// lib/billing/events/).

import { and, desc, eq } from "drizzle-orm";
import type Stripe from "stripe";
import { WITHDRAWAL_PERIOD_DAYS, consumerLocaleFor } from "@repo/legal/commerce";
import { AI_PLAN_CATALOG, PLAN_CATALOG } from "@repo/plan-catalog";
import { getStripe } from "@/lib/billing/stripe";
import { getServiceDb } from "@/lib/db";
import { commerceOrder } from "@/lib/db/schema";
import { sendOrderConfirmationEmail } from "@/lib/email/billing-email";

/** One day, in milliseconds. */
const DAY_MS = 86_400_000;

/**
 * Where the sealed Consumer rights page, its model withdrawal form and the Refund Policy live, per
 * language. The Refund Policy is the link the Terms' refunds sentence carries (`/refunds#bg` in Bulgarian).
 */
const CONSUMER_RIGHTS_LINKS = {
	en: {
		consumerRightsUrl: "https://alethialabs.io/consumer-rights",
		withdrawalFormUrl: "https://alethialabs.io/consumer-rights#withdrawal-form",
		refundPolicyUrl: "https://alethialabs.io/refunds",
	},
	"bg-BG": {
		consumerRightsUrl: "https://alethialabs.io/consumer-rights#bg",
		withdrawalFormUrl: "https://alethialabs.io/consumer-rights#bg-withdrawal-form",
		refundPolicyUrl: "https://alethialabs.io/refunds#bg",
	},
} as const;

/** The display name of the ordered product ("Pro", "AI Plus"), or its id when the catalogue has none. */
function productLabel(productId: string): string {
	return (
		PLAN_CATALOG.find((p) => p.id === productId)?.name ??
		AI_PLAN_CATALOG.find((p) => p.id === productId)?.name ??
		productId
	);
}

/** The billing address: the invoice's own email, else the Stripe customer's. */
async function billingEmailOf(invoice: Stripe.Invoice): Promise<string | null> {
	if (invoice.customer_email) return invoice.customer_email;
	const ref = invoice.customer;
	if (!ref) return null;
	if (typeof ref !== "string") return "email" in ref ? (ref.email ?? null) : null;
	const customer = await getStripe().customers.retrieve(ref);
	return customer.deleted ? null : (customer.email ?? null);
}

/** The Stripe order recorded for `subscriptionId`, the most recent when there is more than one. */
async function orderForSubscription(subscriptionId: string) {
	const [row] = await getServiceDb()
		.select({
			organizationId: commerceOrder.organizationId,
			capacity: commerceOrder.capacity,
			productId: commerceOrder.productId,
			renewsAutomatically: commerceOrder.renewsAutomatically,
			documentVersions: commerceOrder.documentVersions,
			performanceStart: commerceOrder.performanceStart,
			withdrawalPeriodEndsAt: commerceOrder.withdrawalPeriodEndsAt,
			billingCountry: commerceOrder.billingCountry,
			placedAt: commerceOrder.placedAt,
		})
		.from(commerceOrder)
		.where(and(eq(commerceOrder.provider, "stripe"), eq(commerceOrder.stripeSubscriptionId, subscriptionId)))
		.orderBy(desc(commerceOrder.placedAt))
		.limit(1);
	return row ?? null;
}

/**
 * Sends the consumer order confirmation for `invoice` when it is the PAID FIRST invoice of a consumer's
 * Stripe subscription order, and does nothing otherwise (see the file header for why exactly once).
 * Throws when the order read or the send fails; the webhook's `safeEmail` logs it and never fails the
 * event over it.
 */
export async function sendOrderConfirmationForInvoice(
	sub: Stripe.Subscription,
	invoice: Stripe.Invoice,
): Promise<void> {
	if (invoice.billing_reason !== "subscription_create") return;
	// A $0 opening invoice (a card-less trial) is not a paid order.
	if (invoice.amount_paid <= 0) return;
	const order = await orderForSubscription(sub.id);
	if (!order || order.capacity !== "consumer") return;
	// The checkout's own rule: Bulgarian for a BG billing country, English otherwise.
	const locale = consumerLocaleFor(order.billingCountry);
	const links = CONSUMER_RIGHTS_LINKS[locale];
	await sendOrderConfirmationEmail({
		organizationId: order.organizationId,
		billingEmail: await billingEmailOf(invoice),
		capacity: order.capacity,
		productLabel: productLabel(order.productId),
		...links,
		locale,
		// What was actually charged, VAT included — the invoice's figure, not the quote.
		totalMinorUnits: invoice.amount_paid,
		currency: invoice.currency,
		renewsAutomatically: order.renewsAutomatically,
		termsVersion:
			order.documentVersions.documents.find((d) => d.id === "terms")?.version ?? "not recorded",
		// The order's own end of the period; the same fallback the withdrawal action computes with.
		withdrawalPeriodEndsAt:
			order.withdrawalPeriodEndsAt ?? new Date(order.placedAt.getTime() + WITHDRAWAL_PERIOD_DAYS * DAY_MS),
	});
}
