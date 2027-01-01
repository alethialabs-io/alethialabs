// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The dispatcher's half of lib/billing/checkout-country.ts: a `checkout.session.completed` the check
// refuses is NOT synced (no entitlement from it), and one it lets through is synced exactly as before.

import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The org binding (lib/billing/customer-binding.ts) is tests/lib/billing/customer-binding.test.ts's
// subject; here every event is for its org's own stored customer.
vi.mock("@/lib/billing/customer-binding", async (importActual) => ({
	...(await importActual<typeof import("@/lib/billing/customer-binding")>()),
	bindEventToOrg: vi.fn(async () => "own"),
}));
vi.mock("@/lib/analytics/server", () => ({ captureServer: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ grantAiCredits: vi.fn() }));
vi.mock("@/lib/billing/invoices", () => ({ mirrorPaidInvoice: vi.fn(), setInvoiceStatus: vi.fn() }));
vi.mock("@/lib/billing/invoice-facts", () => ({ recordInvoiceFacts: vi.fn(), markRefundedInvoice: vi.fn() }));
vi.mock("@/lib/billing/payment-methods", () => ({ attemptBackupPayment: vi.fn() }));
vi.mock("@/lib/billing/factura/register", () => ({}));
vi.mock("@/lib/billing/invoice-documents", () => ({ getInvoiceDocuments: () => ({ issueForRefund: vi.fn() }) }));
const retrieve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve, list: vi.fn() } }) }));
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
vi.mock("@/lib/realtime/setup-hint", () => ({ emitSetupBillingHint: vi.fn() }));

import type { CheckoutCountryDeps } from "@/lib/billing/checkout-country";
import { syncSubscriptionToBilling } from "@/lib/billing/sync";
import { handleStripeEvent, type WebhookHoldPort } from "@/lib/billing/webhook-handler";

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

/** A completed hosted Checkout of org-1 that started sub_1, the buyer's address in `country`. */
function completedIn(country: string, metadata: Record<string, string> = { organization_id: "org-1" }): Stripe.Event {
	const fixture: unknown = {
		id: "evt_1",
		object: "event",
		type: "checkout.session.completed",
		created: 1_800_000_000,
		data: {
			object: {
				id: "cs_1",
				subscription: "sub_1",
				metadata,
				automatic_tax: { enabled: true },
				customer_details: { address: { country } },
				payment_status: "no_payment_required",
				amount_total: 0,
				currency: "eur",
			},
		},
	};
	if (!isEventFixture(fixture)) throw new Error("event fixture is malformed");
	return fixture;
}

/** Injected checkout-country deps for an org declared in `declared`. */
function declaredIn(declared: string) {
	const cancel = vi.fn(async () => ({}));
	const alert = vi.fn(async () => true);
	const deps: CheckoutCountryDeps = {
		declaredCountry: async () => declared,
		subscriptions: { retrieve: async (id) => ({ id, status: "trialing" }), cancel },
		alert,
	};
	return { deps, cancel, alert };
}

beforeEach(() => {
	vi.mocked(syncSubscriptionToBilling).mockReset();
	vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");
	retrieve.mockReset();
	retrieve.mockResolvedValue({ id: "sub_1", status: "trialing", customer: "cus_1", metadata: {}, items: { data: [] } });
});

describe("checkout.session.completed → the declared country", () => {
	it("a session in the declared country is synced as before", async () => {
		const { deps, cancel } = declaredIn("DE");
		await handleStripeEvent(completedIn("DE"), { holds: noHolds, checkoutCountry: deps, setupHint: vi.fn() });
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
		expect(cancel).not.toHaveBeenCalled();
	});

	it("a session in another country is not synced: cancelled and alerted instead", async () => {
		const { deps, cancel, alert } = declaredIn("CH");
		await handleStripeEvent(completedIn("DE"), { holds: noHolds, checkoutCountry: deps, setupHint: vi.fn() });
		expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it("a session that names no organization is not checked", async () => {
		const { deps, cancel } = declaredIn("CH");
		await handleStripeEvent(completedIn("DE", {}), { holds: noHolds, checkoutCountry: deps, setupHint: vi.fn() });
		expect(cancel).not.toHaveBeenCalled();
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
	});
});
