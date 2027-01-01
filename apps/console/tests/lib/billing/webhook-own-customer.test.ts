// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Stripe dispatcher acts for the org an object names only when the event is for that org's own
// stored customer (lib/billing/customer-binding.ts). Each case runs the real dispatcher and the real
// binding over an injected table of stored customers and purchase records, a fake Stripe and spies for
// every write, email, payment and revenue event, and checks both halves: an own-customer event does what
// it did before, an event for another customer does none of it, is counted, and is acknowledged.

import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/analytics/server", () => ({ captureServer: vi.fn(), captureServerException: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({ grantAiCredits: vi.fn() }));
vi.mock("@/lib/billing/invoices", () => ({ mirrorPaidInvoice: vi.fn(), setInvoiceStatus: vi.fn() }));
vi.mock("@/lib/billing/payment-methods", () => ({ attemptBackupPayment: vi.fn(async () => null) }));
vi.mock("@/lib/billing/invoice-facts", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/invoice-facts")>()),
	recordInvoiceFacts: vi.fn(),
	markRefundedInvoice: vi.fn(),
}));
vi.mock("@/lib/realtime/setup-hint", () => ({ emitSetupBillingHint: vi.fn() }));
// No path this file does not mock may open a socket.
vi.mock("@/lib/db", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db")>()),
	getServiceDb: () => {
		throw new Error("webhook-own-customer.test.ts: no database in this unit suite; mock the module that asked");
	},
	getLockDb: () => {
		throw new Error("webhook-own-customer.test.ts: no database in this unit suite; mock the module that asked");
	},
}));
vi.mock("@/lib/billing/factura/register", () => ({}));
vi.mock("@/lib/billing/invoice-documents", () => ({
	getInvoiceDocuments: () => ({ issueForRefund: vi.fn(async () => {}) }),
	getShadowInvoiceDocuments: () => null,
}));
const stripeMock = vi.hoisted(() => ({
	retrieve: vi.fn(),
	cancel: vi.fn(),
	constructEventAsync: vi.fn(),
}));
vi.mock("@/lib/billing/stripe", () => ({
	getStripe: () => ({
		subscriptions: { retrieve: stripeMock.retrieve, cancel: stripeMock.cancel, list: async () => ({ data: [], has_more: false }) },
		webhooks: { constructEventAsync: stripeMock.constructEventAsync },
	}),
}));
vi.mock("@/lib/billing/sync", () => ({ syncSubscriptionToBilling: vi.fn(), isOrgPlanSubscription: () => true }));
vi.mock("@/lib/email/billing-email", () => ({
	sendCreditPackReceiptEmail: vi.fn(),
	sendPaymentFailedEmail: vi.fn(),
	sendReceiptEmail: vi.fn(),
	sendSubscriptionCanceledEmail: vi.fn(),
	sendTrialEndingEmail: vi.fn(),
	sendTrialEndedEmail: vi.fn(),
}));
vi.mock("@/lib/billing/order-confirmation", () => ({ sendOrderConfirmationForInvoice: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(async () => 1) }));
vi.mock("@/lib/observability/metrics", async (importActual) => ({
	...(await importActual<typeof import("@/lib/observability/metrics")>()),
	recordBillingEventNotApplied: vi.fn(),
}));
vi.mock("@/lib/billing/payment-holds/sweeper", () => ({ wakePaymentHoldSweeper: vi.fn() }));
// The route dispatches with the live binding; here its reads are a table in which org_1 stores `cus_own`.
vi.mock("@/lib/billing/customer-binding", async (importActual) => ({
	...(await importActual<typeof import("@/lib/billing/customer-binding")>()),
	liveCustomerBinding: {
		storedCustomer: async (orgId: string) => (orgId === "org_1" ? "cus_own" : null),
		setupNames: async () => false,
	},
}));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({
	isStripeConfigured: () => true,
	getStripeConfig: () => ({ webhookSecret: "whsec_test" }),
}));
vi.mock("@/lib/billing/webhook-events", () => ({
	claimWebhookEvent: vi.fn(async () => ({ claimed: true })),
	markWebhookEventError: vi.fn(),
	runWebhookEventExactlyOnce: vi.fn(
		async (_provider: string, _id: string, _type: string, handler: () => Promise<void>) => {
			await handler();
			return "handled";
		},
	),
}));

import { POST } from "@/app/api/webhooks/stripe/route";
import { captureServer } from "@/lib/analytics/server";
import { emitAlertEvent } from "@/lib/alerts/emit";
import { grantAiCredits } from "@/lib/billing/ai-quota";
import type { CheckoutCountryDeps } from "@/lib/billing/checkout-country";
import { type CustomerBindingPort, notAppliedAlertKey } from "@/lib/billing/customer-binding";
import { mirrorPaidInvoice } from "@/lib/billing/invoices";
import { attemptBackupPayment } from "@/lib/billing/payment-methods";
import { syncSubscriptionToBilling } from "@/lib/billing/sync";
import { type HandleEventOptions, handleStripeEvent, type WebhookHoldPort } from "@/lib/billing/webhook-handler";
import {
	sendCreditPackReceiptEmail,
	sendPaymentFailedEmail,
	sendReceiptEmail,
	sendSubscriptionCanceledEmail,
	sendTrialEndingEmail,
} from "@/lib/email/billing-email";
import { recordBillingEventNotApplied } from "@/lib/observability/metrics";

const CREATED = 1_790_856_000;

/** The org's own stored customer in every case, unless a case says the org has none. */
const OWN = "cus_own";
/** A customer that is not the org's. */
const OTHER = "cus_other";

/** A create-a-team setup record: the server's own record of a purchase it minted. */
interface SetupRecord {
	subscriptionId: string;
	customerId: string;
	orgId: string | null;
}

/** The binding's reads over a table of stored customers and setup records. */
function customers(stored: Record<string, string | null>, setups: SetupRecord[] = []): CustomerBindingPort {
	return {
		storedCustomer: vi.fn(async (orgId: string) => stored[orgId] ?? null),
		setupNames: vi.fn(async (input: { orgId: string; subscriptionId: string; customerId: string }) =>
			setups.some(
				(s) =>
					s.subscriptionId === input.subscriptionId &&
					s.customerId === input.customerId &&
					(s.orgId === null || s.orgId === input.orgId),
			),
		),
	};
}

/** No hold anywhere. */
const noHolds: WebhookHoldPort = {
	heldInvoice: async () => null,
	holdNamesSubscription: async () => false,
	nudgeSubscription: async () => 0,
	nudgeRefund: async () => 0,
};

/** The checkout-country check, as spies: a call means the check ran. */
function countryCheck(): CheckoutCountryDeps {
	return {
		declaredCountry: vi.fn(async () => "BG"),
		subscriptions: { retrieve: vi.fn(async () => ({ id: "sub_1", status: "active" as const })), cancel: vi.fn(async () => ({})) },
		alert: vi.fn(async () => true),
	};
}

/** An org-plan subscription of `customer` naming `org_1`. */
function sub(customer: string, over: object = {}) {
	return {
		id: "sub_1",
		object: "subscription",
		status: "active",
		customer,
		metadata: { organization_id: "org_1" },
		items: { data: [] },
		trial_end: CREATED + 86_400,
		...over,
	};
}

/** An invoice of `sub_1` on `customer`. */
function invoice(customer: string, over: object = {}) {
	return {
		id: "in_1",
		object: "invoice",
		customer,
		amount_paid: 2900,
		amount_due: 2900,
		currency: "eur",
		billing_reason: "subscription_cycle",
		default_payment_method: "pm_1",
		metadata: {},
		parent: { subscription_details: { subscription: "sub_1" } },
		...over,
	};
}

/** True when a fixture carries the fields the dispatcher reads off an event. */
function isEventFixture(x: unknown): x is Stripe.Event {
	return typeof x === "object" && x !== null && "type" in x && "created" in x && "data" in x;
}

/** An event of `type` around `object`; test mode unless `livemode`. */
function eventOf(type: string, object: object, livemode = false): Stripe.Event {
	const fixture: unknown = { id: `evt_${type}`, object: "event", type, created: CREATED, livemode, data: { object } };
	if (!isEventFixture(fixture)) throw new Error("event fixture is malformed");
	return fixture;
}

/** Dispatches `event` over `port` and the fakes above. */
function dispatch(event: Stripe.Event, port: CustomerBindingPort, extra: HandleEventOptions = {}) {
	return handleStripeEvent(event, { holds: noHolds, customers: port, setupHint: vi.fn(), ...extra });
}

/** Asserts the event did nothing for the org, and was counted as `reason`. */
function expectNothingDone(reason: "other_customer" | "no_link"): void {
	expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
	expect(mirrorPaidInvoice).not.toHaveBeenCalled();
	expect(grantAiCredits).not.toHaveBeenCalled();
	expect(attemptBackupPayment).not.toHaveBeenCalled();
	expect(captureServer).not.toHaveBeenCalled();
	for (const email of [
		sendReceiptEmail,
		sendPaymentFailedEmail,
		sendSubscriptionCanceledEmail,
		sendTrialEndingEmail,
		sendCreditPackReceiptEmail,
	]) {
		expect(email).not.toHaveBeenCalled();
	}
	expect(recordBillingEventNotApplied).toHaveBeenCalledWith({ provider: "stripe", reason, livemode: false });
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(syncSubscriptionToBilling).mockResolvedValue("applied");
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
});

describe("subscription events", () => {
	it("applies an event for the organisation's own customer", async () => {
		const fresh = sub(OWN);
		stripeMock.retrieve.mockResolvedValue(fresh);
		await dispatch(eventOf("customer.subscription.updated", sub(OWN)), customers({ org_1: OWN }));
		expect(syncSubscriptionToBilling).toHaveBeenCalledWith(fresh, expect.objectContaining({ eventAt: new Date(CREATED * 1000) }));
		expect(recordBillingEventNotApplied).not.toHaveBeenCalled();
	});

	it.each(["customer.subscription.created", "customer.subscription.updated"])(
		"ignores a %s event for another customer",
		async (type) => {
			stripeMock.retrieve.mockResolvedValue(sub(OTHER));
			await expect(dispatch(eventOf(type, sub(OTHER)), customers({ org_1: OWN }))).resolves.toEqual({ nudged: 0 });
			expectNothingDone("other_customer");
		},
	);

	it("ignores a deletion for another customer: no write and no cancellation email", async () => {
		await expect(dispatch(eventOf("customer.subscription.deleted", sub(OTHER, { status: "canceled" })), customers({ org_1: OWN }))).resolves.toEqual({ nudged: 0 });
		expectNothingDone("other_customer");
	});

	it("applies a deletion for the organisation's own customer as before", async () => {
		await dispatch(eventOf("customer.subscription.deleted", sub(OWN, { status: "canceled" })), customers({ org_1: OWN }));
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
		expect(sendSubscriptionCanceledEmail).toHaveBeenCalledTimes(1);
	});

	it("sends the trial-ending notice only for the organisation's own customer", async () => {
		await dispatch(eventOf("customer.subscription.trial_will_end", sub(OTHER)), customers({ org_1: OWN }));
		expectNothingDone("other_customer");
		await dispatch(eventOf("customer.subscription.trial_will_end", sub(OWN)), customers({ org_1: OWN }));
		expect(sendTrialEndingEmail).toHaveBeenCalledTimes(1);
	});

	it("handles a subscription that names no organisation as before, without reading the binding", async () => {
		const unnamed = sub(OTHER, { metadata: { created_by: "user_u" } });
		stripeMock.retrieve.mockResolvedValue(unnamed);
		const port = customers({ org_1: OWN });
		await dispatch(eventOf("customer.subscription.updated", unnamed), port);
		expect(syncSubscriptionToBilling).toHaveBeenCalledWith(unnamed, expect.anything());
		expect(port.storedCustomer).not.toHaveBeenCalled();
		expect(recordBillingEventNotApplied).not.toHaveBeenCalled();
	});
});

describe("the first link", () => {
	it("links an organisation with no customer once, through the server's own purchase record", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OWN));
		const port = customers({}, [{ subscriptionId: "sub_1", customerId: OWN, orgId: "org_1" }]);
		await dispatch(eventOf("customer.subscription.updated", sub(OWN)), port);
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
		expect(recordBillingEventNotApplied).not.toHaveBeenCalled();
	});

	it("ignores an event for an organisation with no customer and no purchase record of ours", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		await expect(dispatch(eventOf("customer.subscription.updated", sub(OTHER)), customers({}))).resolves.toEqual({ nudged: 0 });
		expectNothingDone("no_link");
	});

	it("refuses an attempt to re-link the organisation to a different customer", async () => {
		// A purchase record for the other customer does not move an org that already has its own.
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		const port = customers({ org_1: OWN }, [{ subscriptionId: "sub_1", customerId: OTHER, orgId: "org_1" }]);
		await expect(dispatch(eventOf("customer.subscription.updated", sub(OTHER)), port)).resolves.toEqual({ nudged: 0 });
		expectNothingDone("other_customer");
	});
});

describe("checkout, invoice and credit-pack events", () => {
	/** A completed checkout session on `customer` for `org_1`'s subscription. */
	function session(customer: string) {
		return {
			id: "cs_1",
			object: "checkout.session",
			customer,
			subscription: "sub_1",
			metadata: { organization_id: "org_1" },
			automatic_tax: { enabled: true },
			customer_details: { address: { country: "BG" } },
		};
	}

	it("a completed checkout for the organisation's own customer is checked and synced", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OWN));
		const check = countryCheck();
		await dispatch(eventOf("checkout.session.completed", session(OWN)), customers({ org_1: OWN }), { checkoutCountry: check });
		expect(check.declaredCountry).toHaveBeenCalled();
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
	});

	it("ignores a completed checkout for another customer: not checked, cancelled or synced", async () => {
		const check = countryCheck();
		await dispatch(eventOf("checkout.session.completed", session(OTHER)), customers({ org_1: OWN }), { checkoutCountry: check });
		expect(check.declaredCountry).not.toHaveBeenCalled();
		expect(check.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripeMock.retrieve).not.toHaveBeenCalled();
		expectNothingDone("other_customer");
	});

	it("a paid invoice for the organisation's own customer is synced, mirrored and receipted", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OWN));
		await dispatch(eventOf("invoice.payment_succeeded", invoice(OWN)), customers({ org_1: OWN }));
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
		expect(mirrorPaidInvoice).toHaveBeenCalledWith(expect.objectContaining({ id: "in_1" }), "org_1");
		expect(sendReceiptEmail).toHaveBeenCalledTimes(1);
	});

	it("ignores a paid invoice for another customer: not mirrored, receipted or counted as revenue", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		await expect(dispatch(eventOf("invoice.payment_succeeded", invoice(OTHER)), customers({ org_1: OWN }))).resolves.toEqual({ nudged: 0 });
		expectNothingDone("other_customer");
	});

	it("ignores a failed invoice for another customer: no backup-card retry and no email", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		await expect(dispatch(eventOf("invoice.payment_failed", invoice(OTHER)), customers({ org_1: OWN }))).resolves.toEqual({ nudged: 0 });
		expectNothingDone("other_customer");
	});

	it("a failed invoice for the organisation's own customer still tries the backup card", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OWN));
		await dispatch(eventOf("invoice.payment_failed", invoice(OWN)), customers({ org_1: OWN }));
		expect(attemptBackupPayment).toHaveBeenCalledWith(OWN, "in_1", "pm_1");
		expect(sendPaymentFailedEmail).toHaveBeenCalledTimes(1);
	});

	/** A paid credit-pack invoice on `customer` for `org_1`. */
	function pack(customer: string) {
		return invoice(customer, {
			parent: null,
			metadata: { product_type: "ai_credits", organization_id: "org_1", user_id: "user_u", credits: "500" },
		});
	}

	it("a credit pack for the organisation's own customer is granted", async () => {
		await dispatch(eventOf("invoice.payment_succeeded", pack(OWN)), customers({ org_1: OWN }));
		expect(grantAiCredits).toHaveBeenCalledWith({ orgId: "org_1", userId: "user_u", credits: 500, stripeRef: "in_1" });
	});

	it("ignores a credit pack for another customer: nothing is granted", async () => {
		await expect(dispatch(eventOf("invoice.payment_succeeded", pack(OTHER)), customers({ org_1: OWN }))).resolves.toEqual({ nudged: 0 });
		expectNothingDone("other_customer");
	});
});

describe("recording an event that is not applied", () => {
	it("a test-mode event for another customer pages nobody, on every delivery", async () => {
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "org_platform";
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		const event = eventOf("customer.subscription.updated", sub(OTHER));
		await dispatch(event, customers({ org_1: OWN }));
		await dispatch(event, customers({ org_1: OWN }));
		expect(recordBillingEventNotApplied).toHaveBeenCalledTimes(2);
		expect(emitAlertEvent).not.toHaveBeenCalled();
		expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
	});

	it("a live-mode event for another customer is raised with a once-only key; a replay applies nothing either", async () => {
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "org_platform";
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		const event = eventOf("customer.subscription.updated", sub(OTHER), true);
		await dispatch(event, customers({ org_1: OWN }));
		await dispatch(event, customers({ org_1: OWN }));
		expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
		expect(recordBillingEventNotApplied).toHaveBeenCalledWith({ provider: "stripe", reason: "other_customer", livemode: true });
		// Both deliveries carry the same latch, so each rule and channel delivers it once.
		expect(emitAlertEvent).toHaveBeenCalledTimes(2);
		for (const call of vi.mocked(emitAlertEvent).mock.calls) {
			expect(call[3]).toEqual({ once: notAppliedAlertKey("sub_1", "org_1") });
		}
	});

	it("the route acknowledges an event for another customer with a 2xx, so the provider does not retry it", async () => {
		stripeMock.retrieve.mockResolvedValue(sub(OTHER));
		const event = eventOf("customer.subscription.updated", sub(OTHER));
		stripeMock.constructEventAsync.mockResolvedValue(event);
		const res = await POST(new Request("https://console.test/api/webhooks/stripe", {
			method: "POST",
			headers: { "stripe-signature": "t=1,v1=x" },
			body: "{}",
		}));
		expect(res.status).toBe(200);
		expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
		expect(recordBillingEventNotApplied).toHaveBeenCalledWith({ provider: "stripe", reason: "other_customer", livemode: false });
	});
});
