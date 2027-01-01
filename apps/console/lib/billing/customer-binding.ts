// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which organization a Stripe event may act on. The org id an event carries (subscription, session or
// invoice `metadata.organization_id`) names the org; the org's OWN stored customer
// (`organization_billing.stripe_customer_id`) is what binds the event to it. The webhook dispatcher
// (lib/billing/webhook-handler.ts) asks this before any write, email or payment for an org.
//
//   own            the org's stored customer is the event's customer: act on it.
//   first_link     the org has no stored customer yet, and the server's own record of the purchase
//                  (`pending_org_setups`: the create-a-team setup, written when this server minted the
//                  subscription on that customer) names this subscription and this customer, for this
//                  org or for no org yet. The one moment an event may set an org's customer.
//   other_customer the org's stored customer is a different one: not acted on.
//   no_link        the org has no stored customer and nothing of ours ties this event to it: not acted on.
//
// Every org-plan, AI and credit-pack purchase creates or reuses the org's customer through
// `ensureCustomer` (app/server/actions/billing.ts) and stores it BEFORE the subscription, session or
// invoice exists, so each of their events reads `own`. Only the create-a-team purchase, minted before its
// org exists, reaches an org with no stored customer; its setup record is the server-side binding.
//
// An event that is not acted on is still answered 2xx by the route, like every other event the handler
// does not apply, so the provider does not redeliver it forever. It is logged, counted, and raised to the
// operator only in live mode: a test-mode event that is not acted on is expected outside production and
// pages nobody.

import "server-only";
import { and, eq, isNull, or } from "drizzle-orm";
import { alertOperator } from "@/lib/billing/operator-alert";
import { getServiceDb } from "@/lib/db";
import { organizationBilling, pendingOrgSetups } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { recordBillingEventNotApplied } from "@/lib/observability/metrics";

/** What `bindEventToOrg` decided (see the header). */
export type CustomerBinding = "own" | "first_link" | "other_customer" | "no_link";

/** The reads the binding needs; the live ones unless a test injects its own. */
export interface CustomerBindingPort {
	/** The org's stored Stripe customer id, or null when it has no billing row or no customer. */
	storedCustomer(orgId: string): Promise<string | null>;
	/**
	 * Whether a create-a-team setup record of ours names `subscriptionId` on `customerId`, for `orgId`
	 * or for no org yet.
	 */
	setupNames(input: { orgId: string; subscriptionId: string; customerId: string }): Promise<boolean>;
}

/** The live port: one read of `organization_billing`, and one of `pending_org_setups` when needed. */
export const liveCustomerBinding: CustomerBindingPort = {
	async storedCustomer(orgId) {
		const [row] = await getServiceDb()
			.select({ customerId: organizationBilling.stripeCustomerId })
			.from(organizationBilling)
			.where(eq(organizationBilling.organizationId, orgId))
			.limit(1);
		return row?.customerId ?? null;
	},
	async setupNames({ orgId, subscriptionId, customerId }) {
		const rows = await getServiceDb()
			.select({ id: pendingOrgSetups.id })
			.from(pendingOrgSetups)
			.where(
				and(
					eq(pendingOrgSetups.subscription_id, subscriptionId),
					eq(pendingOrgSetups.customer_id, customerId),
					or(isNull(pendingOrgSetups.created_org_id), eq(pendingOrgSetups.created_org_id, orgId)),
				),
			)
			.limit(1);
		return rows.length > 0;
	},
};

/** The event's facts the binding reads. `subscriptionId` is null for an event that names none. */
export interface BindingInput {
	orgId: string;
	customerId: string | null;
	subscriptionId: string | null;
}

/**
 * Decides whether an event naming `orgId` is for that org's own customer (see the header). A read that
 * fails throws, so the event fails and the provider redelivers it, with nothing written.
 */
export async function bindEventToOrg(port: CustomerBindingPort, input: BindingInput): Promise<CustomerBinding> {
	const { orgId, customerId, subscriptionId } = input;
	if (!customerId) return "no_link";
	const stored = await port.storedCustomer(orgId);
	if (stored) return stored === customerId ? "own" : "other_customer";
	if (!subscriptionId) return "no_link";
	return (await port.setupNames({ orgId, subscriptionId, customerId })) ? "first_link" : "no_link";
}

/** Whether a binding lets the event act on the org. */
export function isBound(binding: CustomerBinding): binding is "own" | "first_link" {
	return binding === "own" || binding === "first_link";
}

/** One event the dispatcher did not act on, as it is recorded. */
export interface NotAppliedEvent {
	eventId: string;
	eventType: string;
	/** Stripe's `livemode` on the event: only a live-mode event is raised to the operator. */
	livemode: boolean;
	orgId: string;
	customerId: string | null;
	/** The Stripe object the event is about (a subscription, session or invoice id). */
	objectId: string;
	binding: Exclude<CustomerBinding, "own" | "first_link">;
}

/** The once-only key of the operator alert: one per object and org, however many events it produces. */
export function notAppliedAlertKey(objectId: string, orgId: string): string {
	return `not-own-customer:${objectId}:${orgId}`;
}

/**
 * Records an event that was not acted on: a structured log line and a counter every time, and in live
 * mode an operator alert raised once per object and org. Never throws.
 */
export async function recordNotApplied(event: NotAppliedEvent): Promise<void> {
	log.warn("[stripe] event not applied: not the organization's own customer", {
		event: "billing.webhook.not_own_customer",
		event_id: event.eventId,
		event_type: event.eventType,
		livemode: event.livemode,
		org_id: event.orgId,
		customer_id: event.customerId,
		object_id: event.objectId,
		binding: event.binding,
	});
	try {
		recordBillingEventNotApplied({ provider: "stripe", reason: event.binding, livemode: event.livemode });
	} catch {
		// A metric is never a reason to fail an event.
	}
	if (!event.livemode) return;
	await alertOperator({
		title: "Stripe event for another customer",
		subject: { type: "stripe_customer", id: event.customerId ?? event.objectId },
		once: notAppliedAlertKey(event.objectId, event.orgId),
		summary:
			`${event.eventType} (${event.eventId}) about ${event.objectId} names org ${event.orgId}, but its customer ` +
			`${event.customerId ?? "(none)"} is not the org's own stored customer (${event.binding}). Nothing was applied. ` +
			"Check the object's metadata in the Stripe Dashboard.",
	});
}
