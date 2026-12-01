// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7004: the Stripe dispatcher announces each handled event's subscription to its create-a-team payer
// (lib/realtime/setup-hint.ts), AFTER the event's writes, so the sheet following a settling plan state
// from another org's page reads again. Which subscription an event is about is `subscriptionIdOfEvent`;
// an event that names none, or that failed, announces nothing.

import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/analytics/server", () => ({ captureServer: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ grantAiCredits: vi.fn() }));
vi.mock("@/lib/billing/invoices", () => ({ mirrorPaidInvoice: vi.fn(), setInvoiceStatus: vi.fn() }));
vi.mock("@/lib/billing/invoice-facts", () => ({ recordInvoiceFacts: vi.fn(), markRefundedInvoice: vi.fn() }));
vi.mock("@/lib/billing/payment-methods", () => ({ attemptBackupPayment: vi.fn() }));
vi.mock("@/lib/billing/factura/register", () => ({}));
vi.mock("@/lib/billing/invoice-documents", () => ({ getInvoiceDocuments: () => ({ issueForRefund: vi.fn() }) }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve: vi.fn(), list: vi.fn() } }) }));
vi.mock("@/lib/billing/sync", async (importActual) => ({
	...(await importActual<typeof import("@/lib/billing/sync")>()),
	syncSubscriptionToBilling: vi.fn(),
}));
vi.mock("@/lib/email/billing-email", () => ({
	sendCreditPackReceiptEmail: vi.fn(),
	sendPaymentFailedEmail: vi.fn(),
	sendReceiptEmail: vi.fn(),
	sendSubscriptionCanceledEmail: vi.fn(),
	sendTrialEndedEmail: vi.fn(),
	sendTrialEndingEmail: vi.fn(),
}));
const { emitSetupBillingHint } = vi.hoisted(() => ({ emitSetupBillingHint: vi.fn() }));
vi.mock("@/lib/realtime/setup-hint", () => ({ emitSetupBillingHint }));

import { syncSubscriptionToBilling } from "@/lib/billing/sync";
import { handleStripeEvent, subscriptionIdOfEvent, type WebhookHoldPort } from "@/lib/billing/webhook-handler";

/** A hold port that names no hold. */
const noHolds: WebhookHoldPort = {
	heldInvoice: async () => null,
	holdNamesSubscription: async () => false,
	nudgeSubscription: async () => 0,
	nudgeRefund: async () => 0,
};

/** True when a fixture carries the fields the dispatcher reads off an event. */
function isEventFixture(x: unknown): x is Stripe.Event {
	return typeof x === "object" && x !== null && "type" in x && "created" in x && "data" in x;
}

/** A verified event of `type` carrying `object`. */
function eventOf(type: string, object: object): Stripe.Event {
	const fixture: unknown = { id: "evt_1", object: "event", type, created: 1_800_000_000, data: { object } };
	if (!isEventFixture(fixture)) throw new Error("event fixture is malformed");
	return fixture;
}

const subscription = { id: "sub_setup", status: "canceled", customer: "cus_1", metadata: {}, items: { data: [] } };

beforeEach(() => {
	vi.mocked(syncSubscriptionToBilling).mockReset();
	emitSetupBillingHint.mockReset();
});

describe("subscriptionIdOfEvent", () => {
	it.each(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"])(
		"%s is about its own subscription",
		(type) => {
			expect(subscriptionIdOfEvent(eventOf(type, subscription))).toBe("sub_setup");
		},
	);

	it.each(["invoice.payment_succeeded", "invoice.payment_failed"])(
		"%s is about the subscription its invoice belongs to",
		(type) => {
			const invoice = { id: "in_1", parent: { subscription_details: { subscription: "sub_setup" } } };
			expect(subscriptionIdOfEvent(eventOf(type, invoice))).toBe("sub_setup");
		},
	);

	it("a checkout session is about the subscription it started", () => {
		expect(subscriptionIdOfEvent(eventOf("checkout.session.completed", { subscription: "sub_setup" }))).toBe(
			"sub_setup",
		);
	});

	it("a credit-pack invoice, a voided invoice and a refund name no subscription", () => {
		expect(subscriptionIdOfEvent(eventOf("invoice.payment_succeeded", { id: "in_1", parent: null }))).toBeNull();
		expect(subscriptionIdOfEvent(eventOf("invoice.voided", { id: "in_1" }))).toBeNull();
		expect(subscriptionIdOfEvent(eventOf("charge.refunded", { id: "ch_1" }))).toBeNull();
	});
});

describe("handleStripeEvent → the payer's billing hint", () => {
	it("announces the event's subscription once its writes are done", async () => {
		const order: string[] = [];
		vi.mocked(syncSubscriptionToBilling).mockImplementation(async () => {
			order.push("sync");
			return "ignored";
		});
		const setupHint = vi.fn((id: string) => order.push(`hint:${id}`));

		await handleStripeEvent(eventOf("customer.subscription.deleted", subscription), { holds: noHolds, setupHint });

		expect(order).toEqual(["sync", "hint:sub_setup"]);
	});

	it("uses the live producer when no test injects one", async () => {
		vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");
		await handleStripeEvent(eventOf("customer.subscription.deleted", subscription), { holds: noHolds });
		expect(emitSetupBillingHint).toHaveBeenCalledWith("sub_setup");
	});

	it("an event that failed announces nothing: Stripe redelivers it, and the redelivery announces", async () => {
		vi.mocked(syncSubscriptionToBilling).mockRejectedValue(new Error("db down"));
		const setupHint = vi.fn();

		await expect(
			handleStripeEvent(eventOf("customer.subscription.deleted", subscription), { holds: noHolds, setupHint }),
		).rejects.toThrow("db down");
		expect(setupHint).not.toHaveBeenCalled();
	});

	it("an event that names no subscription announces nothing", async () => {
		const setupHint = vi.fn();
		await handleStripeEvent(eventOf("invoice.voided", { id: "in_1" }), { holds: noHolds, setupHint });
		expect(setupHint).not.toHaveBeenCalled();
	});
});
