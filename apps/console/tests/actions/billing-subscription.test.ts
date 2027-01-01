// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the SUBSCRIPTION / CHECKOUT / SEAT / CREDIT-PACK / PAYMENT-METHOD /
// CANCEL / PORTAL / TAX-ID billing server actions. We stub the boundary (PDP guard, the Stripe
// client, the billing record/queries, the seat counter, collaboration gate, the sub→billing sync,
// and the Stripe config) and assert each action's ORCHESTRATION + BRANCHING and the EXACT Stripe
// call args. The catalog/credit-pack math (creditPack, AI_CREDIT_PACKS) and the plan catalog
// (planMeta) run for real. The Usage/resource/billing-summary actions are covered separately by
// billing-usage.test.ts — this file deliberately does NOT touch them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Direct card checkout's switch (lib/billing/provider/direct-card.ts) is ON for these tests: they drive
// the Stripe purchase actions past it, and its own rule is tested in tests/lib/billing/direct-card.test.ts.
vi.mock("@/lib/billing/provider/direct-card", async (importActual) => ({
	...(await importActual<typeof import("@/lib/billing/provider/direct-card")>()),
	assertDirectCardCheckoutEnabled: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => {
	// The billing page's reads enforce `manage_billing` with `authorizeRead` (no activity row per
	// allowed live refetch, #6127); the writes with `authorize`. One mock answers both, so every test below
	// states one permission outcome for the read and the write alike.
	const authorize = vi.fn();
	// `authorizeDeferred` answers what `authorize` answers, but is its own spy, so a test can tell an
	// action that records its allow up front from one that records it after the fact (#6733).
	const authorizeDeferred = vi.fn((...args: Parameters<typeof authorize>) => authorize(...args));
	return { currentActor: vi.fn(), authorize, authorizeDeferred, authorizeRead: authorize, authorizeQuiet: authorize, authorizeInOrg: vi.fn() };
});
vi.mock("@/lib/authz/activity", () => ({ recordAllowed: vi.fn() }));
// The exactly-once ledger a saved card's SetupIntent is claimed in (#6733): a stand-in that answers
// "claimed" the first time an id is seen and "already there" every time after.
const claimed = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/billing/webhook-events", () => ({
	claimWebhookEvent: vi.fn(async (_provider: string, id: string) => {
		if (claimed.has(id)) return { claimed: false, alreadyDone: true };
		claimed.add(id);
		return { claimed: true };
	}),
	markWebhookEventDone: vi.fn(async () => undefined),
}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/billing/invoices", () => ({
	listOrgInvoices: vi.fn(),
	getOrgInvoice: vi.fn(),
}));
vi.mock("@/lib/billing/queries", () => ({
	getOrgBilling: vi.fn(),
	upsertOrgBilling: vi.fn(),
}));
// The client's timeout constants are the real values: the mint deadline is computed from them. Both
// clients answer with the same fake; which one a call went through is asserted where it matters.
vi.mock("@/lib/billing/stripe", () => ({
	getStripe: vi.fn(),
	getPurchaseStripe: vi.fn(),
	STRIPE_REQUEST_TIMEOUT_MS: 20_000,
	STRIPE_MAX_NETWORK_RETRIES: 1,
}));
// `isOrgPlanSubscription` is real: the org-plan live check (#5977) classifies with the one definition in
// lib/billing/sync.ts, which reads the plan line the way the webhook's sync does.
vi.mock("@/lib/billing/sync", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/billing/sync")>();
	return {
		isOrgPlanSubscription: actual.isOrgPlanSubscription,
		planFromSubscription: actual.planFromSubscription,
		syncSubscriptionToBilling: vi.fn(),
	};
});
// The server-side setup record (#5445) is its own module, tested against real Postgres in
// tests/integration/pending-org-setups.test.ts. Here only its CALLS are asserted; the validation
// schemas run for real.
vi.mock("@/lib/billing/pending-org-setup", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/billing/pending-org-setup")>();
	return {
		pendingOrgSetupBillingSchema: actual.pendingOrgSetupBillingSchema,
		pendingOrgSetupSlugSchema: actual.pendingOrgSetupSlugSchema,
		REPLACEABLE_SUBSCRIPTION_STATUSES: actual.REPLACEABLE_SUBSCRIPTION_STATUSES,
		UNLINKED_SETUP_CUSTOMER_CAP: actual.UNLINKED_SETUP_CUSTOMER_CAP,
		FORGETTABLE_RELEASES: actual.FORGETTABLE_RELEASES,
		// The open-setup guard and its closer (#5714). By default no open setup names the org and the
		// closer changes nothing; the tests of ADR 0002's C-cases opt into the REAL closer
		// (`useRealCloser`), which then runs its compare-and-set writes over the queue below.
		closePendingOrgSetup: vi.fn(async () => null),
		// Real: it only writes a structured line to console.info, which the #5714 tests read.
		logBillingEvent: actual.logBillingEvent,
		openPendingOrgSetupsForOrg: vi.fn(async () => []),
		settleOpenSetup: vi.fn(async () => "open"),
		findSetupOrg: vi.fn(),
		forgetPendingOrgSetup: vi.fn(),
		markPendingOrgSetupDeclared: vi.fn(),
		markPendingOrgSetupLinked: vi.fn(),
		// ADR 0002 S9: the link's refusal records its reason; by default it closes nothing.
		recordSetupRefusal: vi.fn(async () => null),
		pendingOrgSetupFor: vi.fn(),
		recordPendingOrgSetup: vi.fn(),
		savePendingOrgSetupDetails: vi.fn(),
		unfinishedPendingOrgSetups: vi.fn(),
		unlinkedPendingOrgSetupCustomers: vi.fn(),
		// ADR 0002 S8: by default the user has no payment hold and no other record to live-check.
		liveCheckSetupCustomers: vi.fn(async () => ({ kind: "all", customers: [] })),
		newestUnlinkedSetupAt: vi.fn(async () => null),
		openPaymentHoldOn: vi.fn(async () => null),
		latestReleasedHoldOn: vi.fn(async () => null),
		paymentHoldsOfPayer: vi.fn(async () => [...holdFake.remembered.values()]),
	};
});
// The create-a-team purchase closes a subscription only under a payment hold (ADR 0002 S8). The hold
// machine and its store are pinned on their own (tests/lib/billing/payment-holds.test.ts, and against
// Postgres in tests/integration/payment-holds.test.ts), and the purchase's hold cases run against the
// real machine in billing-new-org-holds.test.ts. Here a hold opens, and `advanceHold` settles it the way
// the machine does for a provably unpaid checkout — the lease fence, a void, then a cancel stamped with
// the hold — so these tests pin the purchase's orchestration around it.
vi.mock("@/lib/billing/payment-holds/store", () => ({
	payerLeaseKey: (payer: string) => `user:${payer}`,
	openHold: vi.fn(async (_lease: unknown, input: { subscriptionId: string; customerId: string; invoiceId: string }) => ({
		kind: "opened",
		hold: {
			id: `hold_${input.subscriptionId}`,
			subscription_id: input.subscriptionId,
			customer_id: input.customerId,
			invoice_id: input.invoiceId,
			state: "closing",
			release_reason: null,
		},
	})),
	writeHoldState: vi.fn(),
	reserveRefundAttempt: vi.fn(),
	releaseHold: vi.fn(),
	nudgeHold: vi.fn(),
	claimHoldNotice: vi.fn(),
	unclaimHoldNotice: vi.fn(),
}));
// A test that needs the hold to stay OPEN sets `holdFake.stays`; every hold left open is remembered and
// read back as the user's holds by the next purchase (`paymentHoldsOfPayer`), as the table would.
const holdFake = vi.hoisted(() => ({
	stays: null as null | { state: string; lastPay: string },
	remembered: new Map<string, unknown>(),
}));
vi.mock("@/lib/billing/payment-holds/machine", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/billing/payment-holds/machine")>();
	return {
		...actual,
		advanceHold: vi.fn(
			async (
				hold: { id: string; subscription_id: string; invoice_id: string },
				deps: { fence: () => Promise<void>; writer: StripeWriterForHolds },
			) => {
				if (holdFake.stays) {
					const open = { ...hold, state: holdFake.stays.state, last_pay: holdFake.stays.lastPay };
					holdFake.remembered.set(open.id, open);
					return { outcome: "open", hold: open, rows: [], observation: null, alerted: false };
				}
				await deps.fence();
				await deps.writer.invoices.voidInvoice(hold.invoice_id);
				await deps.fence();
				await deps.writer.subscriptions.cancel(hold.subscription_id, {
					cancellation_details: { comment: `alethia:checkout_closed:${hold.id}` },
				});
				const released = { ...hold, state: "released", release_reason: "voided_unpaid" };
				return { outcome: "released", hold: released, rows: [], observation: null, alerted: false };
			},
		),
	};
});
/** The two Stripe writes the fake `advanceHold` makes. */
interface StripeWriterForHolds {
	invoices: { voidInvoice(id: string): Promise<unknown> };
	subscriptions: { cancel(id: string, params: unknown): Promise<unknown> };
}
// `alertPaymentNeedsSupport` awaits `emitAlertEvent` and reports whether a delivery was queued (#5489).
// Default: nothing was queued — no rule is bound to a channel — so no copy may claim an alert was raised.
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(async () => 0), emitAlertEventSafe: vi.fn() }));
// The purchase lock (#5489) is a Postgres advisory lock, tested against real Postgres in
// tests/integration/purchase-lock.test.ts. Here it is an in-memory mutex per key with the same
// contract — calls with one key run one after another — so a test can run two purchases at once and
// see whether the action took the lock around the right steps.
const purchaseLockTails = vi.hoisted(() => new Map<string, Promise<void>>());
vi.mock("@/lib/billing/purchase-lock", () => ({
	withPurchaseLock: vi.fn(async <T,>(key: string, fn: () => Promise<T>) => {
		const prior = purchaseLockTails.get(key) ?? Promise.resolve();
		let release: () => void = () => undefined;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		purchaseLockTails.set(key, prior.then(() => mine));
		await prior;
		try {
			return { acquired: true, value: await fn() };
		} finally {
			release();
		}
	}),
}));
// The user's purchase lease (ADR 0002 §4.4, #5741) is a row in `purchase_leases`, tested against real
// Postgres in tests/integration/payment-hold-lease.test.ts. Here it is an in-memory mutex per key, and
// every renewal goes through `renewLease`, which holds by default; a test that loses the lease makes it
// answer false from the point it chooses. The fences are built from it exactly as the real module does.
const purchaseLease = vi.hoisted(() => {
	class PurchaseLeaseLostError extends Error {}
	const tails = new Map<string, Promise<void>>();
	return { PurchaseLeaseLostError, tails, renewLease: vi.fn(async (_lease: unknown, _min?: number) => true) };
});
vi.mock("@/lib/billing/purchase-lease", () => ({
	PurchaseLeaseLostError: purchaseLease.PurchaseLeaseLostError,
	renewPurchaseLease: purchaseLease.renewLease,
	fenceFor: (lease: { key: string }, minRemainingMs = 0) => async () => {
		if (!(await purchaseLease.renewLease(lease, minRemainingMs))) {
			throw new purchaseLease.PurchaseLeaseLostError(lease.key);
		}
	},
	withPurchaseLease: vi.fn(async <T,>(key: string, fn: (lease: { key: string; holder: string }) => Promise<T>) => {
		const prior = purchaseLease.tails.get(key) ?? Promise.resolve();
		let release: () => void = () => undefined;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		purchaseLease.tails.set(key, prior.then(() => mine));
		await prior;
		try {
			return { acquired: true, value: await fn({ key, holder: "holder-1" }) };
		} finally {
			release();
		}
	}),
}));
vi.mock("@/lib/billing/seats", () => ({ countBillableSeats: vi.fn() }));
vi.mock("@/lib/billing/collaboration", () => ({ canOrgInvite: vi.fn() }));
// The paid-conversion gate is MOCKED OPEN here, deliberately.
//
// Every conversion action now passes through it (#2372), and it refuses by default: PAID_MARKETS is
// empty, so a real call declines before Stripe is ever reached. This file is about the STRIPE
// ORCHESTRATION — line items, seat quantities, tax parameters — and leaving the gate live would make
// every test here assert the gate's refusal instead, over and over.
//
// Two other things keep that from becoming a hole. The gate's own rules are tested against the real
// implementation in packages/legal (commerce.test.ts) and lib/billing/eligibility; and
// tests/billing/eligibility-coverage.test.ts asserts STRUCTURALLY that each of these actions still
// calls it — so a mock that made the gate disappear entirely would red there, not pass quietly here.
// The refusal is also exercised end-to-end below ("refuses a conversion the eligibility gate declines").
vi.mock("@/lib/billing/eligibility", () => ({
	assertOrgPaidConversionAllowed: vi.fn(async () => undefined),
	assertPaidConversionAllowed: vi.fn(async () => undefined),
	hasAcceptedCurrentDocuments: vi.fn(async () => true),
	acceptanceRequiredDocuments: vi.fn(() => []),
	paidConversionStatus: vi.fn(async () => ({ allowed: true })),
	PaidConversionNotAllowedError: class extends Error {
		readonly reason: string;
		constructor(reason: string, message: string) {
			super(message);
			this.reason = reason;
		}
	},
}));
// The order record and the pre-mint payer facts (#7324) are their own module, pinned in
// tests/billing/paid-order.test.ts. Here every order prepares and records, so the tests keep asserting
// the Stripe orchestration; the tax-ID rule runs for real.
vi.mock("@/lib/billing/paid-order", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/billing/paid-order")>();
	return {
		...actual,
		preparePaidOrder: vi.fn(async (input: { orgId: string; userId: string }) => ({
			organizationId: input.orgId,
			placedByUserId: input.userId,
			capacity: "organization",
			authorityAttestation: "Director",
			billingCountry: "US",
			billingState: "NY",
			vatIdStatus: null,
			vatId: null,
			billingName: "Acme",
			billingAddress: { line1: "1 Main St", line2: null, city: "NYC", postalCode: "10001", region: "NY", country: "US" },
		})),
		recordPaidOrder: vi.fn(async () => "order-1"),
		// The create-a-team purchase's address step (pinned in tests/billing/paid-order.test.ts): here every
		// address is present, unless a test makes it refuse.
		requireCustomerBillingAddress: vi.fn(async () => ({ billingName: "NewCo", address: { line1: "1 Main St", line2: null, city: "NYC", postalCode: "10001", region: "NY", country: "US" } })),
	};
});
// The trial's ceilings (REL-L19) count in the bucket table; their decision and store are tested under
// tests/lib/billing/trial. Here they admit every start, and the offer is open, so the trial cases
// below keep asserting the Stripe orchestration they were written for.
vi.mock("@/lib/billing/trial", () => ({
	trialSalesOpen: vi.fn(() => true),
	personTrialAvailable: vi.fn(async () => true),
	reserveTrial: vi.fn(async () => ({ slots: [] })),
	releaseTrial: vi.fn(async () => undefined),
}));
vi.mock("@/lib/billing/config", () => ({
	deploymentMode: vi.fn(() => "self-managed"),
	getStripeConfig: vi.fn(() => ({ appUrl: "https://app.test" })),
	isStripeConfigured: vi.fn(() => true),
	isBillingConfigured: vi.fn(() => true),
	isStripeTaxEnabled: vi.fn(() => false),
	meterPriceIdForPlan: vi.fn(() => undefined),
	priceIdForPlan: vi.fn((plan: string) => `price_${plan}`),
	aiPriceIdForTier: vi.fn((tier: string) => `price_${tier}`),
	aiTierForPriceId: vi.fn((priceId: string) =>
		priceId === "price_ai_plus" ? "ai_plus" : priceId === "price_ai_max" ? "ai_max" : null,
	),
	planForPriceId: vi.fn(() => null),
	getPublishableKey: vi.fn(() => ""),
	RUNNER_MINUTES_METER_EVENT: "alethia_runner_minutes",
}));

import { assertOrgPaidConversionAllowed } from "@/lib/billing/eligibility";
import { personTrialAvailable, releaseTrial, reserveTrial, trialSalesOpen } from "@/lib/billing/trial";
import { withPurchaseLease } from "@/lib/billing/purchase-lease";
import { withPurchaseLock } from "@/lib/billing/purchase-lock";
import {
	attachTaxIdToCustomer,
	cancelSubscription,
	changeSubscriptionPlan as boundChangeSubscriptionPlan,
	createAiSubscriptionIntent as boundCreateAiSubscriptionIntent,
	createBillingPortalSession,
	createCheckoutSession as boundCreateCheckoutSession,
	createCreditPackIntent,
	createNewOrgSubscriptionIntent as boundCreateNewOrgSubscriptionIntent,
	confirmCardSaved,
	createSetupIntent,
	createSubscriptionIntent as boundCreateSubscriptionIntent,
	detachPaymentMethod,
	getBillingDetails,
	getCollaborationAccess,
	getProOffer,
	findUnfinishedNewOrgSetup,
	isOrgSlugAvailable,
	linkSubscriptionToNewOrg,
	resolveNewOrgSetup,
	resumeSubscription,
	saveNewOrgSetupDetails,
	saveTaxId,
	setCustomerBillingAddress,
	setDefaultPaymentMethod,
	startProTrial as boundStartProTrial,
	updateBillingAddress,
} from "@/app/server/actions/billing";
// The billing page's READS moved to the read router's billing domain (#6127); their bodies are
// the same functions, tested here against the same mocked boundary.
import {
	getPlanHistory,
	listInvoices,
	listPaymentMethods,
	listTransactions,
} from "@/lib/rpc/procedures/billing";
import { authorize, authorizeDeferred, authorizeInOrg, currentActor } from "@/lib/authz/guard";
import { recordAllowed } from "@/lib/authz/activity";
import { getServiceDb } from "@/lib/db";
import { getOrgBilling, upsertOrgBilling } from "@/lib/billing/queries";
import { listOrgInvoices } from "@/lib/billing/invoices";
import { getPurchaseStripe, getStripe } from "@/lib/billing/stripe";
import { STRIPE_INVOICE_FOOTER } from "@/lib/billing/receipt-footer";
import {
	forgetSalePrices,
	PriceChangedError,
} from "@/lib/billing/sale-prices";
import { type QuoteBinding, SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { matching } from "../lib/billing/sale-price-fixtures";
import { syncSubscriptionToBilling } from "@/lib/billing/sync";
import { openHold } from "@/lib/billing/payment-holds/store";
import {
	closePendingOrgSetup,
	findSetupOrg,
	forgetPendingOrgSetup,
	markPendingOrgSetupDeclared,
	markPendingOrgSetupLinked,
	openPendingOrgSetupsForOrg,
	pendingOrgSetupFor,
	type PendingOrgSetupRow,
	recordPendingOrgSetup,
	recordSetupRefusal,
	savePendingOrgSetupDetails,
	settleOpenSetup,
	unfinishedPendingOrgSetups,
	unlinkedPendingOrgSetupCustomers,
} from "@/lib/billing/pending-org-setup";
import { countBillableSeats } from "@/lib/billing/seats";
import {
	PaidOrderRefusedError,
	type PreparedOrder,
	preparePaidOrder,
	recordPaidOrder,
	requireCustomerBillingAddress,
} from "@/lib/billing/paid-order";
import { IMMEDIATE_START_CONSENT, IMMEDIATE_START_REQUIRED_MESSAGE } from "@/lib/billing/immediate-start";
import { emitAlertEvent } from "@/lib/alerts/emit";
import { canOrgInvite } from "@/lib/billing/collaboration";
import {
	getStripeConfig,
	isBillingConfigured,
	isStripeConfigured,
	isStripeTaxEnabled,
	meterPriceIdForPlan,
	planForPriceId,
} from "@/lib/billing/config";

// Every client-facing purchase REQUIRES the quote of the price its sheet showed (lib/billing/sale-prices.ts).
// The tests below that are about something else start their sale as the server does, unbound
// (`SERVER_STARTED_SALE`); the binding tests pass a quote of their own, which takes precedence, and the
// `bound*` names are the actions themselves.
type Unquoted<T> = Omit<T, "priceQuote"> & { priceQuote?: QuoteBinding };
const createCheckoutSession = (
	plan: Parameters<typeof boundCreateCheckoutSession>[0],
	opts?: Unquoted<Parameters<typeof boundCreateCheckoutSession>[1]>,
) => boundCreateCheckoutSession(plan, { priceQuote: SERVER_STARTED_SALE, ...opts });
const createSubscriptionIntent = (
	plan: Parameters<typeof boundCreateSubscriptionIntent>[0],
	opts?: Unquoted<Parameters<typeof boundCreateSubscriptionIntent>[1]>,
) => boundCreateSubscriptionIntent(plan, { priceQuote: SERVER_STARTED_SALE, ...opts });
const createAiSubscriptionIntent = (
	tier: Parameters<typeof boundCreateAiSubscriptionIntent>[0],
	opts?: Unquoted<Parameters<typeof boundCreateAiSubscriptionIntent>[1]>,
) => boundCreateAiSubscriptionIntent(tier, { priceQuote: SERVER_STARTED_SALE, ...opts });
const createNewOrgSubscriptionIntent = (
	plan: Parameters<typeof boundCreateNewOrgSubscriptionIntent>[0],
	opts: Unquoted<Parameters<typeof boundCreateNewOrgSubscriptionIntent>[1]>,
) => boundCreateNewOrgSubscriptionIntent(plan, { priceQuote: SERVER_STARTED_SALE, ...opts });
const startProTrial = (opts?: Unquoted<Parameters<typeof boundStartProTrial>[0]>) =>
	boundStartProTrial({ priceQuote: SERVER_STARTED_SALE, ...opts });
const changeSubscriptionPlan = (plan: Parameters<typeof boundChangeSubscriptionPlan>[0], quote: QuoteBinding = SERVER_STARTED_SALE) =>
	boundChangeSubscriptionPlan(plan, quote);


const authz = vi.mocked(authorize);
const authzInOrg = vi.mocked(authorizeInOrg);
const actor = vi.mocked(currentActor);
const orgBilling = vi.mocked(getOrgBilling);
const orgInvoicesList = vi.mocked(listOrgInvoices);

/** A thenable drizzle-ish chain whose terminal `await` pops the next queued result set. */
function makeDb() {
	const queue: unknown[][] = [];
	const chain: Record<string, unknown> = {};
	for (const m of [
		"from",
		"where",
		"limit",
		"innerJoin",
		"leftJoin",
		"set",
		"values",
		"returning",
		"onConflictDoUpdate",
		"orderBy",
	]) {
		chain[m] = () => chain;
	}
	// Every `.set(...)` payload, in order — what an UPDATE wrote (#5714's compare-and-set writes).
	const sets: unknown[] = [];
	chain.set = (values: unknown) => {
		sets.push(values);
		return chain;
	};
	(chain as { then: unknown }).then = (
		resolve: (v: unknown) => unknown,
		reject?: (e: unknown) => unknown,
	) => Promise.resolve(queue.shift() ?? []).then(resolve, reject);
	const select = vi.fn(() => chain);
	const update = vi.fn(() => chain);
	const insert = vi.fn(() => chain);
	const del = vi.fn(() => chain);
	// The setup closer's transaction (#6052): it runs on this same db. Its raw statements (`execute`: the
	// lock timeout, the committed-hold probe, the LOCK) answer no rows and do NOT pop `queue`, so the
	// queued results still line up with the reads and the compare-and-set.
	const execute = vi.fn(async () => []);
	const base = { select, update, insert, delete: del, execute };
	const transaction = vi.fn(async (fn: (tx: typeof base) => Promise<unknown>) => fn(base));
	const db = { ...base, transaction };
	return { db, queue, select, update, insert, sets, execute, transaction };
}

/** A fully-stubbed Stripe client with every method the billing actions touch. */
function makeStripe() {
	return {
		subscriptions: {
			create: vi.fn(),
			retrieve: vi.fn(),
			update: vi.fn(),
			cancel: vi.fn(),
			list: vi.fn(),
		},
		customers: {
			create: vi.fn(),
			retrieve: vi.fn(),
			update: vi.fn(),
			listTaxIds: vi.fn(),
			deleteTaxId: vi.fn(),
			createTaxId: vi.fn(),
		},
		checkout: { sessions: { create: vi.fn(), expire: vi.fn() } },
		billingPortal: { sessions: { create: vi.fn() } },
		paymentIntents: { create: vi.fn(), retrieve: vi.fn() },
		refunds: { create: vi.fn() },
		invoicePayments: { list: vi.fn() },
		setupIntents: { create: vi.fn(), retrieve: vi.fn() },
		paymentMethods: { list: vi.fn(), retrieve: vi.fn(), detach: vi.fn() },
		invoices: {
			list: vi.fn(),
			create: vi.fn(),
			finalizeInvoice: vi.fn(),
			retrieve: vi.fn(),
			voidInvoice: vi.fn(),
		},
		invoiceItems: { create: vi.fn() },
		charges: { list: vi.fn() },
		// `list` answers nothing by default, so a sale falls back to the configured ids (lib/billing/sale-prices.ts).
		prices: { retrieve: vi.fn(), list: vi.fn() },
	};
}

/**
 * An invoice's payments as `invoicePayments.list` returns them with the PaymentIntent expanded — one
 * per PaymentIntent status given. The invoice payment is `open` (not settled) for each, so the
 * PaymentIntent alone decides.
 */
function invoicePayments(...intentStatuses: string[]) {
	return {
		has_more: false,
		data: intentStatuses.map((status) => ({
			status: "open",
			payment: { type: "payment_intent", payment_intent: { id: "pi_1", status } },
		})),
	};
}

/**
 * The licensed line an org-plan subscription carries, as `subscriptions.list` returns it. The org-plan
 * sweep classifies each `incomplete` subscription by it (`isOrgPlanSubscription`, ADR 0002 §10.2 F2), so
 * a sweep fixture needs one to be read as the org's plan.
 */
const PLAN_ITEMS = { data: [{ price: { id: "price_pro", recurring: { usage_type: "licensed" } } }] };

type StripeMock = ReturnType<typeof makeStripe>;
let stripe: StripeMock;
let db: ReturnType<typeof makeDb>;

beforeEach(() => {
	vi.clearAllMocks();
	purchaseLockTails.clear();
	purchaseLease.tails.clear();
	holdFake.stays = null;
	holdFake.remembered.clear();
	purchaseLease.renewLease.mockReset();
	purchaseLease.renewLease.mockResolvedValue(true);
	stripe = makeStripe();
	db = makeDb();
	// Default: the buyer is the org's one billable seat. `clearAllMocks` keeps a value a test set.
	vi.mocked(countBillableSeats).mockResolvedValue(1);
	vi.mocked(getStripe).mockReturnValue(stripe as never);
	vi.mocked(getPurchaseStripe).mockReturnValue(stripe as never);
	vi.mocked(getServiceDb).mockReturnValue(db.db as never);
	// Default: no dangling incomplete subs to clean up (cancelIncompleteSubscriptions).
	stripe.subscriptions.list.mockResolvedValue({ data: [] } as never);
	// Default: an `incomplete` subscription's first payment awaits the customer — provably unpaid.
	stripe.invoicePayments.list.mockResolvedValue(invoicePayments("requires_payment_method"));
	// Default: a cancelled subscription's latest invoice is still `open` (cancelling does not void it),
	// and voiding it succeeds.
	stripe.invoices.retrieve.mockResolvedValue({ status: "open" });
	stripe.invoices.voidInvoice.mockResolvedValue({ status: "void" });
	// Default: the caller has no earlier unfinished setup record, so no customer to reuse or sweep.
	vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: [] });
	// Default: the org has no billing row. `clearAllMocks` keeps an implementation a test set, and the
	// link reads the row before it writes (#5714) — a leftover live row would refuse it. Reset, not
	// cleared: a `mockResolvedValueOnce` a failed test never consumed would leak into the next one.
	orgBilling.mockReset();
	orgBilling.mockResolvedValue(null);
	vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([]);
	vi.mocked(settleOpenSetup).mockResolvedValue("open");
	vi.mocked(closePendingOrgSetup).mockResolvedValue(null);
	// Default: a real org with the manage_billing permission.
	authz.mockResolvedValue({ orgId: "org-1", userId: "user-1" } as never);
	authzInOrg.mockResolvedValue({ orgId: "org-1", userId: "user-1" } as never);
	actor.mockResolvedValue({ orgId: "org-1", userId: "user-1" } as never);
	vi.mocked(isStripeConfigured).mockReturnValue(true);
	vi.mocked(isStripeTaxEnabled).mockReturnValue(false);
	vi.mocked(meterPriceIdForPlan).mockReturnValue(undefined);
});

/** The payer the `preparePaidOrder` mock returns by default: a US business. */
const US_BUSINESS_PAYER: PreparedOrder = {
	organizationId: "org-1",
	placedByUserId: "user-1",
	capacity: "organization",
	authorityAttestation: "Director",
	billingCountry: "US",
	billingState: "NY",
	vatIdStatus: null,
	vatId: null,
	billingName: "Acme",
	billingAddress: { line1: "1 Main St", line2: null, city: "NYC", postalCode: "10001", region: "NY", country: "US" },
};

// ── createCheckoutSession ────────────────────────────────────────────────────
describe("createCheckoutSession", () => {
	it("builds a subscription Checkout with a 30-day trial for Pro and returns the url", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({
			url: "https://checkout.test/sess",
		} as never);

		const r = await createCheckoutSession("pro" as never);

		expect(r).toEqual({ url: "https://checkout.test/sess" });
		const args = stripe.checkout.sessions.create.mock.calls[0][0];
		expect(args).toMatchObject({
			mode: "subscription",
			customer: "cus_1",
			line_items: [{ price: "price_pro", quantity: 1 }],
			allow_promotion_codes: true,
			// Card only at launch (lib/billing/card-checkout.ts).
			payment_method_types: ["card"],
			success_url:
				"https://app.test/dashboard/settings/billing?checkout=success",
			cancel_url:
				"https://app.test/dashboard/settings/billing?checkout=cancelled",
		});
		expect(args.subscription_data).toEqual({
			metadata: { organization_id: "org-1" },
			trial_period_days: 30,
		});
		// Tax disabled by default → no automatic_tax block.
		expect(args.automatic_tax).toBeUndefined();
	});

	// Pay now (the Start Pro modal's second card) is charged today, for the org's billable seats: the
	// order lib/billing/pro-order.ts computes and the modal quotes (page look r5 §6, finding 1).
	it.each([
		{ seats: 1, quantity: 1 },
		{ seats: 3, quantity: 3 },
		{ seats: 0, quantity: 1 },
	])("Pay now with $seats billable seat(s) sells quantity $quantity and no trial", async ({ seats, quantity }) => {
		vi.mocked(countBillableSeats).mockResolvedValue(seats);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

		await createCheckoutSession("pro", { priceQuote: "price_pro", start: "pay-now" });

		const args = stripe.checkout.sessions.create.mock.calls[0][0];
		expect(args.line_items).toEqual([{ price: "price_pro", quantity }]);
		expect(args.subscription_data).toEqual({ metadata: { organization_id: "org-1" } });
		expect(args.subscription_data.trial_period_days).toBeUndefined();
	});

	it("a free-first-month Checkout bills the org's billable seats too", async () => {
		vi.mocked(countBillableSeats).mockResolvedValue(3);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

		await createCheckoutSession("pro", { priceQuote: "price_pro", start: "first-month-free" });

		const args = stripe.checkout.sessions.create.mock.calls[0][0];
		expect(args.line_items).toEqual([{ price: "price_pro", quantity: 3 }]);
		expect(args.subscription_data.trial_period_days).toBe(30);
	});

	it("omits the trial for a flat (enterprise) plan", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

		await createCheckoutSession("enterprise" as never);

		const args = stripe.checkout.sessions.create.mock.calls[0][0];
		expect(args.subscription_data).toEqual({
			metadata: { organization_id: "org-1" },
		});
		expect(args.subscription_data.trial_period_days).toBeUndefined();
	});

	it("adds the metered line item when a runner-minutes meter is configured", async () => {
		vi.mocked(meterPriceIdForPlan).mockReturnValue("price_meter_pro");
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

		await createCheckoutSession("pro" as never);

		expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items).toEqual([
			{ price: "price_pro", quantity: 1 },
			{ price: "price_meter_pro" },
		]);
	});

	it("sells the Prices holding the sell-now lookup keys over the configured ids", async () => {
		forgetSalePrices();
		stripe.prices.list.mockResolvedValue({
			data: [matching("price_pro_v2", "pro"), matching("price_meter_v2", "runner_minutes")],
			has_more: false,
		});
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);
		try {
			await createCheckoutSession("pro");
		} finally {
			// The answer is cached for minutes; the other tests sell the configured ids.
			forgetSalePrices();
		}
		expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items).toEqual([
			{ price: "price_pro_v2", quantity: 1 },
			{ price: "price_meter_v2" },
		]);
	});

	it("refuses a quote that is not the sale about to be charged, before any Stripe write", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		await expect(createCheckoutSession("pro", { priceQuote: "price_pro_old" })).rejects.toBeInstanceOf(
			PriceChangedError,
		);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it("charges the quote it was shown", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);
		await createCheckoutSession("pro", { priceQuote: "price_pro" });
		expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items).toEqual([{ price: "price_pro", quantity: 1 }]);
	});

	it("enables Stripe Tax collection when configured", async () => {
		vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

		await createCheckoutSession("pro" as never);

		const args = stripe.checkout.sessions.create.mock.calls[0][0];
		expect(args.automatic_tax).toEqual({ enabled: true });
		expect(args.tax_id_collection).toEqual({ enabled: true });
		expect(args.customer_update).toEqual({ name: "auto", address: "auto" });
	});

	// The buyer cells of a Stripe-direct sale (lib/billing/stripe-tax.ts). Stripe Tax computes each cell's
	// tax from the customer's address and tax ID; what the console must send is the same automatic tax and
	// required address for all of them, and the tax-ID field only outside the EU.
	describe("Stripe Tax, per buyer cell", () => {
		const cells: { cell: string; payer: Partial<PreparedOrder>; taxIdField: boolean }[] = [
			{ cell: "BG consumer", payer: { capacity: "consumer", billingCountry: "BG" }, taxIdField: false },
			{ cell: "EU consumer (DE)", payer: { capacity: "consumer", billingCountry: "DE" }, taxIdField: false },
			{
				cell: "EU business with a VAT number (DE)",
				payer: { capacity: "organization", billingCountry: "DE", vatIdStatus: "given", vatId: "DE123456789" },
				taxIdField: false,
			},
			{
				cell: "BG business with a VAT number",
				payer: { capacity: "organization", billingCountry: "BG", vatIdStatus: "given", vatId: "BG999999999" },
				taxIdField: false,
			},
			{ cell: "non-EU business (US)", payer: { capacity: "organization", billingCountry: "US" }, taxIdField: true },
			{ cell: "non-EU business (GB)", payer: { capacity: "organization", billingCountry: "GB" }, taxIdField: true },
		];

		for (const { cell, payer, taxIdField } of cells) {
			it(`${cell}: automatic tax, a required billing address, tax-ID field ${taxIdField ? "on" : "off"}`, async () => {
				vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
				vi.mocked(preparePaidOrder).mockResolvedValueOnce({ ...US_BUSINESS_PAYER, ...payer });
				orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
				stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

				// A consumer cell needs the immediate-start consent (lib/billing/immediate-start.ts).
				await createCheckoutSession("pro" as never, { immediateStart: IMMEDIATE_START_CONSENT });

				const args = stripe.checkout.sessions.create.mock.calls[0][0];
				expect(args.automatic_tax).toEqual({ enabled: true });
				expect(args.billing_address_collection).toBe("required");
				expect(args.tax_id_collection).toEqual({ enabled: taxIdField });
				expect(args.customer_update).toEqual({ name: "auto", address: "auto" });
				// The declared billing country decides, consumer or business: EUR in the EU, USD elsewhere
				// (lib/billing/sale-currency.ts), always passed so Stripe's IP lookup cannot differ.
				expect(args.currency).toBe(payer.billingCountry === "US" || payer.billingCountry === "GB" ? "usd" : "eur");
			});
		}

		it("with Stripe Tax off, sends none of it", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

			await createCheckoutSession("pro" as never);

			const args = stripe.checkout.sessions.create.mock.calls[0][0];
			for (const key of ["automatic_tax", "billing_address_collection", "tax_id_collection", "customer_update"]) {
				expect(args[key]).toBeUndefined();
			}
			expect(args.currency).toBe("usd");
		});
	});

	// The pricing page's currency (`/start?currency=`) never decides the charge; the declared billing
	// country does (lib/billing/sale-currency.ts). A difference is explained beside the pay button.
	describe("the currency the pricing page showed", () => {
		const MULTI = { currency: "usd", currency_options: { usd: {}, eur: { unit_amount: 1800 } } };

		it("charges a non-EU business in USD even when it was shown EUR, and says so", async () => {
			vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			stripe.prices.retrieve.mockResolvedValue(MULTI as never);
			stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

			await createCheckoutSession("pro" as never, { shownCurrency: "eur" });

			expect(stripe.prices.retrieve).toHaveBeenCalledWith("price_pro", { expand: ["currency_options"] });
			const args = stripe.checkout.sessions.create.mock.calls[0][0];
			expect(args.currency).toBe("usd");
			expect(args.custom_text?.submit?.message).toMatch(/billed in US dollars/);
		});

		it("charges an EU billing country shown USD in EUR, and says so before payment", async () => {
			vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
			vi.mocked(preparePaidOrder).mockResolvedValueOnce({
				...US_BUSINESS_PAYER,
				capacity: "consumer",
				billingCountry: "BG",
			});
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			stripe.prices.retrieve.mockResolvedValue(MULTI as never);
			stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

			await createCheckoutSession("pro" as never, {
				shownCurrency: "usd",
				immediateStart: IMMEDIATE_START_CONSENT,
			});

			const args = stripe.checkout.sessions.create.mock.calls[0][0];
			expect(args.currency).toBe("eur");
			expect(args.custom_text?.submit?.message).toMatch(/Customers in your billing country are billed in euros\./);
		});

		it("ignores a shown currency the live price cannot bill in", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			stripe.prices.retrieve.mockResolvedValue({ currency: "usd", currency_options: null } as never);
			stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

			await createCheckoutSession("pro" as never, { shownCurrency: "eur" });

			expect(stripe.checkout.sessions.create.mock.calls[0][0].currency).toBe("usd");
		});
	});

	it("mints + persists a Stripe customer on first use, then checks out", async () => {
		orgBilling.mockResolvedValue(null); // no existing customer
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]); // user row
		db.queue.push([{ name: "Acme" }]); // org row
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: "u" } as never);

		await createCheckoutSession("pro" as never);

		expect(stripe.customers.create).toHaveBeenCalledWith({
			email: "owner@test.io",
			name: "Acme",
			metadata: { organization_id: "org-1", created_by: "user-1" },
			invoice_settings: { footer: STRIPE_INVOICE_FOOTER },
		});
		expect(upsertOrgBilling).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org-1",
				stripeCustomerId: "cus_new",
			}),
		);
		expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe(
			"cus_new",
		);
	});

	it("refuses the personal scope before any Stripe call", async () => {
		authz.mockResolvedValue({ orgId: "user-1", userId: "user-1" } as never);
		await expect(createCheckoutSession("pro" as never)).rejects.toThrow(
			/Create an organization/,
		);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it("refuses when hosted billing isn't configured", async () => {
		vi.mocked(isStripeConfigured).mockReturnValue(false);
		await expect(createCheckoutSession("pro" as never)).rejects.toThrow(
			/not enabled on this deployment/,
		);
	});

	it("throws if Stripe returns no checkout url", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.checkout.sessions.create.mockResolvedValue({ url: null } as never);
		await expect(createCheckoutSession("pro" as never)).rejects.toThrow(
			/did not return a checkout URL/,
		);
	});
});

// ── createSubscriptionIntent (embedded) ──────────────────────────────────────
describe("createSubscriptionIntent", () => {
	it("a changed price is a typed refusal the sheet re-renders on, with nothing minted", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		const r = await createSubscriptionIntent("pro", { priceQuote: "price_pro_old" });
		expect(r).toEqual({ error: expect.stringContaining("The price changed"), priceChanged: true });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(stripe.customers.create).not.toHaveBeenCalled();
	});

	it("a catalog figure (null quote) is refused the same way: the sheet loads the live price", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		expect(await createSubscriptionIntent("pro", { priceQuote: null })).toMatchObject({ priceChanged: true });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("a call that sends no quote at all is refused the same way: only the server can start an unbound sale", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		// What a browser that forgot the field sends; the type requires it, the wire cannot.
		const noQuote: Parameters<typeof boundCreateSubscriptionIntent>[1] = JSON.parse("{}");
		expect(await boundCreateSubscriptionIntent("pro", noQuote)).toMatchObject({ priceChanged: true });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("a Price replaced between the sheet and the purchase is refused; the next sheet's quote is charged", async () => {
		forgetSalePrices();
		try {
			stripe.prices.list.mockResolvedValue({
				data: [matching("price_pro_v2", "pro"), matching("price_meter_v2", "runner_minutes")],
				has_more: false,
			});
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			vi.mocked(countBillableSeats).mockResolvedValue(1);
			// The sheet showed the configured Price; the key has since moved to v2.
			expect(await createSubscriptionIntent("pro", { priceQuote: "price_pro" })).toMatchObject({ priceChanged: true });
			stripe.subscriptions.create.mockResolvedValue({
				id: "sub_1",
				latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
			} as never);
			await createSubscriptionIntent("pro", { priceQuote: "price_pro_v2+price_meter_v2" });
			expect(stripe.subscriptions.create.mock.calls[0][0].items).toEqual([
				{ price: "price_pro_v2", quantity: 1 },
				{ price: "price_meter_v2" },
			]);
		} finally {
			forgetSalePrices();
		}
	});

	it("seeds the seat quantity from billable members and returns the client secret", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(4);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
		} as never);

		const r = await createSubscriptionIntent("pro" as never);

		// This invoice double carries no totals, so there is no quote to show (lib/billing/checkout-quote.ts).
		expect(r).toEqual({ clientSecret: "cs_1", subscriptionId: "sub_1", currency: "usd", quote: null });
		const args = stripe.subscriptions.create.mock.calls[0][0];
		expect(args).toMatchObject({
			customer: "cus_1",
			items: [{ price: "price_pro", quantity: 4 }],
			payment_behavior: "default_incomplete",
			// Card only at launch, saved for the renewals (lib/billing/card-checkout.ts).
			payment_settings: { save_default_payment_method: "on_subscription", payment_method_types: ["card"] },
			expand: ["latest_invoice.confirmation_secret"],
			metadata: { organization_id: "org-1" },
		});
	});

	it("returns the first invoice's net, VAT and total as the order summary's quote", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: {
				confirmation_secret: { client_secret: "cs_1" },
				total: 3480,
				total_excluding_tax: 2900,
				currency: "eur",
			},
		} as never);

		const r = await createSubscriptionIntent("pro" as never);

		expect(r).toMatchObject({
			quote: {
				net: { minor: 2900, currency: "eur" },
				tax: { minor: 580, currency: "eur" },
				total: { minor: 3480, currency: "eur" },
				renews: "month",
			},
		});
	});

	it("mints with automatic tax when Stripe Tax is on, and without it when off", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
		} as never);

		await createSubscriptionIntent("pro" as never);
		expect(stripe.subscriptions.create.mock.calls[0][0].automatic_tax).toBeUndefined();

		vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
		await createSubscriptionIntent("pro" as never);
		expect(stripe.subscriptions.create.mock.calls[1][0].automatic_tax).toEqual({ enabled: true });
	});

	it.each([
		["FR consumer", { capacity: "consumer" as const, billingCountry: "FR" }, "eur"],
		["DE business", { capacity: "organization" as const, billingCountry: "DE" }, "eur"],
		["NO business (EEA)", { capacity: "organization" as const, billingCountry: "NO" }, "eur"],
		["US business", { capacity: "organization" as const, billingCountry: "US" }, "usd"],
		["CH business", { capacity: "organization" as const, billingCountry: "CH" }, "usd"],
		["GB business", { capacity: "organization" as const, billingCountry: "GB" }, "usd"],
	])("mints in the declared country's currency, Stripe Tax on or off: %s → %s", async (_cell, payer, expected) => {
		for (const taxOn of [true, false]) {
			vi.mocked(isStripeTaxEnabled).mockReturnValue(taxOn);
			vi.mocked(preparePaidOrder).mockResolvedValueOnce({ ...US_BUSINESS_PAYER, ...payer });
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", billingCountry: payer.billingCountry } as never);
			vi.mocked(countBillableSeats).mockResolvedValue(1);
			stripe.subscriptions.create.mockResolvedValue({
				id: "sub_1",
				latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
			} as never);

			const r = await createSubscriptionIntent("pro" as never, { immediateStart: IMMEDIATE_START_CONSENT });

			expect(stripe.subscriptions.create.mock.lastCall?.[0].currency).toBe(expected);
			expect(r).toMatchObject({ currency: expected });
			expect(r).not.toHaveProperty("currencyPinned");
		}
	});

	it("floors the seat quantity at 1 when there are no billable members", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(0);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
		} as never);

		await createSubscriptionIntent("pro" as never);
		expect(stripe.subscriptions.create.mock.calls[0][0].items[0].quantity).toBe(
			1,
		);
	});

	it("uses quantity 1 (flat) for enterprise and never counts seats", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
		} as never);

		await createSubscriptionIntent("enterprise" as never);
		expect(stripe.subscriptions.create.mock.calls[0][0].items[0].quantity).toBe(
			1,
		);
		expect(countBillableSeats).not.toHaveBeenCalled();
	});

	it("threads the billing email into ensureCustomer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
		} as never);

		await createSubscriptionIntent("pro" as never, {
			billingEmail: "ap@test.io",
		});
		expect(stripe.customers.update).toHaveBeenCalledWith("cus_1", {
			email: "ap@test.io",
		});
	});

	// #5455: the sweep cancelled every `incomplete` subscription on the customer by status alone — one
	// whose first payment was processing included — and then minted a second purchase beside it.
	it("keeps an incomplete subscription whose payment is processing, and refuses rather than mint beside it", async () => {
		orgBilling.mockResolvedValue(null);
		stripe.customers.create.mockResolvedValue({ id: "cus_1" });
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_inflight", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_1" }],
		});
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: "cs_1" } },
		});

		await expect(createSubscriptionIntent("pro")).resolves.toEqual({
			error: expect.stringMatching(/still being processed/),
		});
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("throws when Stripe returns no invoice", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: null,
		} as never);
		await expect(createSubscriptionIntent("pro" as never)).rejects.toThrow(
			/did not return an invoice/,
		);
	});

	it("throws when the invoice has no payment client secret", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_1",
			latest_invoice: { confirmation_secret: { client_secret: null } },
		} as never);
		await expect(createSubscriptionIntent("pro" as never)).rejects.toThrow(
			/did not return a payment client secret/,
		);
	});
	// #5463: the refusal said "try again in a minute", then "up to 23 hours". A payment that is not proven
	// unpaid blocks a new purchase until it settles, and a bank debit can take several business days.
	it("the refusal says the block lasts until the payment settles, and promises neither a minute nor 23 hours", async () => {
		orgBilling.mockResolvedValue(null);
		stripe.customers.create.mockResolvedValue({ id: "cus_1" });
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_inflight", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_1" }],
		});
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));

		const r = await createSubscriptionIntent("pro");

		expect(r).toEqual({ error: expect.stringMatching(/several business days to settle, and a new purchase stays blocked until it does/) });
		expect(r).not.toEqual({ error: expect.stringMatching(/in a minute/) });
		expect(r).not.toEqual({ error: expect.stringMatching(/23 hours/) });
	});

	// #5463: Stripe has no conditional cancel. A payment completed between the read that proved the
	// subscription unpaid and the cancel was cancelled after it was taken, and a second purchase minted
	// beside it. It is now read again after the cancel: the taken payment is refunded under an
	// idempotency key, and nothing new is minted.
	it("a first payment that succeeds between the read and the cancel is refunded once, and nothing new is minted", async () => {
		orgBilling.mockResolvedValue(null);
		stripe.customers.create.mockResolvedValue({ id: "cus_1" });
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_racing", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_1" }],
		});
		stripe.invoicePayments.list
			.mockResolvedValueOnce(invoicePayments("requires_payment_method"))
			.mockResolvedValueOnce(invoicePayments("succeeded"));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		await expect(createSubscriptionIntent("pro")).resolves.toEqual({
			error: expect.stringMatching(/refunded in full/),
		});
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_racing");
		expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
		expect(stripe.refunds.create).toHaveBeenCalledWith(
			{ payment_intent: "pi_1" },
			{ idempotencyKey: "refund-cancelled-first-payment-pi_1" },
		);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	// #5463: a payment that starts processing between the read that proved the subscription unpaid and
	// the cancel refuses THAT purchase and alerts an operator. Nothing records the refusal (the hold
	// lifecycle is designed first, #5506): the retry finds the subscription `canceled`, which the
	// sweep (it lists `incomplete` only) cannot see, and mints — exactly what origin/dev did on the FIRST
	// request. This pins that gap so the design issue's fix flips it, and pins that the refusal copy
	// promises neither a block nor "won't be charged twice".
	it("a payment that starts processing between the read and the cancel refuses that purchase and alerts; the retry is not remembered", async () => {
		vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		const racing = { id: "sub_racing", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_1" };
		stripe.subscriptions.list
			.mockResolvedValueOnce({ data: [racing] })
			.mockResolvedValue({ data: [] });
		stripe.subscriptions.retrieve.mockResolvedValue({ ...racing, status: "canceled" });
		stripe.invoicePayments.list
			.mockResolvedValueOnce(invoicePayments("requires_payment_method"))
			.mockResolvedValue(invoicePayments("processing"));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		const first = await createSubscriptionIntent("pro");
		expect(first).toEqual({ error: expect.stringMatching(/could not confirm that an earlier checkout was closed/) });
		expect(first).toEqual({ error: expect.stringMatching(/Try again later.*contact support at support@alethialabs\.io/) });
		expect(first).not.toEqual({ error: expect.stringMatching(/stays blocked|won't be charged twice/) });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(emitAlertEvent).toHaveBeenCalledWith(
			"org-platform",
			"system.platform.payment_needs_support",
			expect.objectContaining({ resource_id: "sub_racing", summary: expect.stringContaining("refunded by hand") }),
		);

		// The retry: nothing remembers the refusal, so it mints (#5506).
		await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ subscriptionId: "sub_second" });
		expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
		vi.unstubAllEnvs();
	});

	// #5489 review blocker: cancelling a subscription leaves its open invoice payable. A tab still showing
	// the cancelled subscription's PaymentElement could confirm it after the sweep minted a second one,
	// and the customer paid twice. The invoice is now voided before the subscription counts as settled.
	it("voids the open invoice of a never-paid subscription the sweep cancels, before minting, so a stale tab cannot pay it", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_stale", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_stale" }],
		});
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ subscriptionId: "sub_second" });
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_stale");
		expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_stale");
		expect(stripe.invoices.voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
			stripe.subscriptions.create.mock.invocationCallOrder[0],
		);
	});

	it("an invoice that is no longer payable (already void) is not voided again, and the purchase goes ahead", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_stale", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_stale" }],
		});
		stripe.invoices.retrieve.mockResolvedValue({ status: "void" });
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ subscriptionId: "sub_second" });
		expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
	});

	it("a void that fails alerts and refuses — nothing is minted beside an invoice a stale tab could still pay", async () => {
		vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		const stale = { id: "sub_stale", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_stale" };
		stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
		stripe.invoices.voidInvoice.mockRejectedValue(new Error("Stripe is unavailable"));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		await expect(createSubscriptionIntent("pro")).resolves.toEqual({
			error: expect.stringMatching(/could not confirm that an earlier checkout was closed/),
		});
		expect(emitAlertEvent).toHaveBeenCalledWith(
			"org-platform",
			"system.platform.payment_needs_support",
			expect.objectContaining({ resource_id: "sub_stale", summary: expect.stringContaining("could not be voided") }),
		);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		vi.unstubAllEnvs();
	});

	// #5489 advisory: two tabs that opened the upgrade sheet at once each read "nothing in flight" and
	// each minted a payable subscription. The purchase now runs under a per-org lock, so the second
	// request sweeps (and voids) the first one's subscription instead of minting beside it.
	it("two purchases started at once leave ONE payable subscription: the second sweeps and voids the first", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		const live = new Map<string, { id: string; status: string; items: typeof PLAN_ITEMS; latest_invoice: string }>();
		let minted = 0;
		stripe.subscriptions.create.mockImplementation(async () => {
			minted += 1;
			const id = `sub_${minted}`;
			live.set(id, { id, status: "incomplete", items: PLAN_ITEMS, latest_invoice: `in_${id}` });
			return { id, latest_invoice: { confirmation_secret: { client_secret: `cs_${id}` } } };
		});
		stripe.subscriptions.list.mockImplementation(async () => ({
			data: [...live.values()].filter((sub) => sub.status === "incomplete"),
		}));
		stripe.subscriptions.cancel.mockImplementation(async (id: string) => {
			const sub = live.get(id);
			if (sub) sub.status = "canceled";
			return sub;
		});

		const [first, second] = await Promise.all([
			createSubscriptionIntent("pro"),
			createSubscriptionIntent("pro"),
		]);

		expect(first).toMatchObject({ subscriptionId: "sub_1" });
		expect(second).toMatchObject({ subscriptionId: "sub_2" });
		expect([...live.values()].filter((sub) => sub.status === "incomplete").map((sub) => sub.id)).toEqual([
			"sub_2",
		]);
		expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_sub_1");
	});

	// #5489 advisory: the support copy said the payment "went through" when nothing proved it.
	it("a payment that is not a PaymentIntent is reported as unconfirmed, not as one that went through", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_racing", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_1" }],
		});
		stripe.invoicePayments.list
			.mockResolvedValueOnce(invoicePayments("requires_payment_method"))
			.mockResolvedValue({
				has_more: false,
				data: [{ status: "paid", payment: { type: "charge", charge: "ch_1" } }],
			});

		const r = await createSubscriptionIntent("pro");

		expect(r).toEqual({ error: expect.stringMatching(/could not confirm what happened to an earlier payment/) });
		expect(r).not.toEqual({ error: expect.stringMatching(/went through/) });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	// #5489 review blocker (fail closed): a cancel that failed — a 429, a 5xx, a dropped connection — was
	// read as "already gone", and a second subscription was minted beside one whose PaymentIntent a stale
	// tab could still confirm. It is now re-read once, and unless Stripe shows it ended the purchase is
	// refused. It is still `incomplete`, so the next purchase's sweep finds it again.
	describe("a sweep cancel that fails is never read as gone", () => {
		const stale = { id: "sub_stale", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_stale" };
		beforeEach(() => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			vi.mocked(countBillableSeats).mockResolvedValue(1);
			stripe.subscriptions.create.mockResolvedValue({
				id: "sub_second",
				latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
			});
		});
		afterEach(() => {
			vi.unstubAllEnvs();
		});

		it("a 429 on the cancel, and a re-read that still shows it incomplete: alerted, refused, nothing minted", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
			stripe.subscriptions.cancel.mockRejectedValue(
				Object.assign(new Error("Too many requests"), { statusCode: 429 }),
			);
			stripe.subscriptions.retrieve.mockResolvedValue(stale);

			const r = await createSubscriptionIntent("pro");

			expect(r).toEqual({ error: expect.stringMatching(/nothing new was started/) });
			expect(r).not.toEqual({ error: expect.stringMatching(/stays blocked|won't be charged twice/) });
			expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_stale");
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({ resource_id: "sub_stale", summary: expect.stringContaining("reads incomplete") }),
			);
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("a cancel that fails and a re-read that fails too: refused, nothing minted", async () => {
			stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
			stripe.subscriptions.cancel.mockRejectedValue(new Error("socket hang up"));
			stripe.subscriptions.retrieve.mockRejectedValue(new Error("socket hang up"));

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({
				error: expect.stringMatching(/nothing new was started/),
			});
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("a cancel whose response was lost — the re-read shows it canceled — is settled like any cancel: voided, then minted", async () => {
			stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
			stripe.subscriptions.cancel.mockRejectedValue(new Error("socket hang up"));
			stripe.subscriptions.retrieve.mockResolvedValue({ ...stale, status: "canceled" });

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ subscriptionId: "sub_second" });
			expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_stale");
			expect(stripe.invoices.voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
				stripe.subscriptions.create.mock.invocationCallOrder[0],
			);
		});

		it("the next purchase's sweep finds the still-incomplete one again, cancels it once that lands, voids its invoice, and only then mints", async () => {
			stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
			stripe.subscriptions.cancel
				.mockRejectedValueOnce(Object.assign(new Error("Stripe is unavailable"), { statusCode: 503 }))
				.mockResolvedValue({ ...stale, status: "canceled" });
			stripe.subscriptions.retrieve.mockResolvedValue(stale);

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({
				error: expect.stringMatching(/nothing new was started/),
			});

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ subscriptionId: "sub_second" });
			expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
			expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_stale");
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(1);
		});

		it("a void that fails but whose re-read shows the invoice void is proven, and the purchase goes ahead", async () => {
			stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
			stripe.invoices.retrieve.mockResolvedValueOnce({ status: "open" }).mockResolvedValue({ status: "void" });
			stripe.invoices.voidInvoice.mockRejectedValue(new Error("socket hang up"));

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ subscriptionId: "sub_second" });
		});

		it("an invoice that reads paid although no PaymentIntent took money is refused, never minted beside", async () => {
			stripe.subscriptions.list.mockResolvedValue({ data: [stale] });
			stripe.invoices.retrieve.mockResolvedValue({ status: "paid" });

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({
				error: expect.stringMatching(/could not confirm what happened to an earlier payment/),
			});
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});
	});

	// #5489 review blocker: the customer was told "Our team has been alerted" whether or not any alert
	// reached anyone. It is said only when a delivery was queued to a bound channel.
	describe("the unconfirmed-payment copy claims an alert only when one was delivered", () => {
		beforeEach(() => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			stripe.subscriptions.list.mockResolvedValue({
				data: [{ id: "sub_racing", status: "incomplete", items: PLAN_ITEMS, latest_invoice: "in_1" }],
			});
			stripe.invoicePayments.list
				.mockResolvedValueOnce(invoicePayments("requires_payment_method"))
				.mockResolvedValue({
					has_more: false,
					data: [{ status: "paid", payment: { type: "charge", charge: "ch_1" } }],
				});
		});
		afterEach(() => {
			vi.unstubAllEnvs();
		});

		it("no operator org configured: no alert is claimed, and the customer is sent to the support inbox", async () => {
			const r = await createSubscriptionIntent("pro");

			expect(r).toEqual({ error: expect.stringMatching(/Contact support at support@alethialabs\.io/) });
			expect(r).not.toEqual({ error: expect.stringMatching(/alert/i) });
			expect(emitAlertEvent).not.toHaveBeenCalled();
		});

		it("an operator org with no rule bound to a channel (nothing queued): no alert is claimed", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(0);

			const r = await createSubscriptionIntent("pro");

			expect(emitAlertEvent).toHaveBeenCalled();
			expect(r).toEqual({ error: expect.stringMatching(/Contact support at support@alethialabs\.io/) });
			expect(r).not.toEqual({ error: expect.stringMatching(/alert/i) });
		});

		it("an alert emit that throws: no alert is claimed, and nothing is thrown at the customer", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockRejectedValue(new Error("database is down"));

			const r = await createSubscriptionIntent("pro");

			expect(r).toEqual({ error: expect.stringMatching(/Contact support at support@alethialabs\.io/) });
			expect(r).not.toEqual({ error: expect.stringMatching(/alert/i) });
		});

		it("a delivery queued to a bound channel: the copy says an alert was raised", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);

			const r = await createSubscriptionIntent("pro");

			expect(r).toEqual({ error: expect.stringMatching(/We have raised an alert with our team/) });
			expect(r).toEqual({ error: expect.stringMatching(/support@alethialabs\.io/) });
		});
	});

});

// ── startProTrial ────────────────────────────────────────────────────────────
describe("startProTrial", () => {
	it("a changed price refuses the trial as a typed result, gives the reservation back, and mints nothing", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		const r = await startProTrial({ priceQuote: "price_pro_old" });
		expect(r).toEqual({ error: expect.stringContaining("The price changed"), priceChanged: true });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(releaseTrial).toHaveBeenCalled();
	});

	it("a call with no quote is refused like a changed price, and the reservation is given back", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		const noQuote: Parameters<typeof boundStartProTrial>[0] = JSON.parse("{}");
		expect(await boundStartProTrial(noQuote)).toMatchObject({ priceChanged: true });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(releaseTrial).toHaveBeenCalled();
	});

	it("creates a card-less 30-day trial, syncs it, and burns the account's trial flag", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]); // user trial flag
		db.queue.push([]); // accountHasLiveSubscription → none
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			status: "none",
		} as never);
		stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" } as never);
		db.queue.push([]); // final user UPDATE (proTrialConsumedAt stamp)

		await startProTrial();

		const args = stripe.subscriptions.create.mock.calls[0][0];
		expect(args).toMatchObject({
			customer: "cus_1",
			items: [{ price: "price_pro", quantity: 1 }],
			trial_period_days: 30,
			trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
			metadata: { organization_id: "org-1" },
		});
		// No card collected → must NOT use the incomplete-payment behavior.
		expect(args.payment_behavior).toBeUndefined();
		expect(syncSubscriptionToBilling).toHaveBeenCalledWith({ id: "sub_trial" });
		// The trial flag is stamped only AFTER Stripe accepts the sub.
		expect(db.update).toHaveBeenCalledTimes(1);
	});

	// A trial minted without automatic tax converted into an untaxed invoice.
	it("mints the trial with automatic tax when Stripe Tax is on, placing the customer by the declared country", async () => {
		vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			status: "none",
			payerCapacity: "consumer",
			billingCountry: "DE",
			billingState: null,
		} as never);
		stripe.customers.retrieve.mockResolvedValue({ id: "cus_1", address: null } as never);
		stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" } as never);
		db.queue.push([]);

		await startProTrial();

		expect(stripe.customers.update).toHaveBeenCalledWith("cus_1", { address: { country: "DE" } });
		const args = stripe.subscriptions.create.mock.calls[0][0];
		expect(args.automatic_tax).toEqual({ enabled: true });
		// A German billing country is billed in EUR.
		expect(args.currency).toBe("eur");
	});

	it("keeps an address the customer already has, and skips automatic tax where Stripe cannot place it", async () => {
		vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			status: "none",
			payerCapacity: "organization",
			billingCountry: "US",
			billingState: "NY",
		} as never);
		stripe.customers.retrieve.mockResolvedValue({ id: "cus_1", address: { country: "US", postal_code: null } } as never);
		stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" } as never);
		db.queue.push([]);

		await startProTrial();

		expect(stripe.customers.update).not.toHaveBeenCalledWith("cus_1", expect.objectContaining({ address: expect.anything() }));
		expect(stripe.subscriptions.create.mock.calls[0][0].automatic_tax).toBeUndefined();
	});

	it("with Stripe Tax off, reads no customer and sends no automatic tax", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" } as never);
		db.queue.push([]);

		await startProTrial();

		expect(stripe.customers.retrieve).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create.mock.calls[0][0].automatic_tax).toBeUndefined();
	});

	it("refuses when the account already consumed its trial (flag set)", async () => {
		db.queue.push([{ proTrialConsumedAt: new Date("2026-01-01") }]);
		await expect(startProTrial()).rejects.toThrow(/already used its free Pro trial/);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("refuses when the account already owns a live org (flag never stamped)", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]); // flag unset
		db.queue.push([{ status: "active" }]); // but owns a live sub
		await expect(startProTrial()).rejects.toThrow(/already used its free Pro trial/);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("refuses when the active org already has a live subscription", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]); // no other live org
		orgBilling.mockResolvedValue({
			stripeSubscriptionId: "sub_live",
			status: "trialing",
		} as never);
		await expect(startProTrial()).rejects.toThrow(/already has an active subscription/);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	// Decision M12 (#6907): the trial passes the purchase gate, and is refused for the same reasons.
	it("is refused by the paid-conversion gate for the reason a purchase is, before any ceiling or Stripe call", async () => {
		vi.mocked(assertOrgPaidConversionAllowed).mockRejectedValueOnce(
			new Error("Alethia is not yet able to sell to customers in this country"),
		);
		await expect(startProTrial()).rejects.toThrow(/not yet able to sell/);
		expect(assertOrgPaidConversionAllowed).toHaveBeenCalledWith("user-1", "org-1", null, "stripe");
		expect(reserveTrial).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	// The gate asks the market of the seller the trial starts on: a Paddle org's trial is a local grant
	// that converts through Paddle (the merchant of record), so it is judged by Paddle's market — the
	// one `trialSalesOpen` (= `paidSalesOpen`) offered it under on a Paddle instance.
	it("asks Paddle's market for an org whose billing routes to Paddle", async () => {
		orgBilling.mockResolvedValue({ billingProvider: "paddle", status: "none" } as never);
		vi.mocked(assertOrgPaidConversionAllowed).mockRejectedValueOnce(
			new Error("Alethia is not yet able to sell to customers in this country"),
		);
		await expect(startProTrial()).rejects.toThrow(/not yet able to sell/);
		expect(assertOrgPaidConversionAllowed).toHaveBeenCalledWith("user-1", "org-1", null, "paddle");
		expect(reserveTrial).not.toHaveBeenCalled();
	});

	it("reserves the ceilings for the org and the person before the mint", async () => {
		db.queue.push([{ proTrialConsumedAt: null, email: "ada@example.test" }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" } as never);
		db.queue.push([]);
		await startProTrial();
		expect(reserveTrial).toHaveBeenCalledWith({ orgId: "org-1", email: "ada@example.test" });
		expect(releaseTrial).not.toHaveBeenCalled();
	});

	it("starts no trial when a ceiling is full", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		vi.mocked(reserveTrial).mockRejectedValueOnce(new Error("Too many Pro trials have been started from your network"));
		await expect(startProTrial()).rejects.toThrow(/from your network/);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("gives the reservation back when Stripe creates nothing", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		stripe.subscriptions.create.mockRejectedValue(new Error("stripe down"));
		await expect(startProTrial()).rejects.toThrow(/stripe down/);
		expect(releaseTrial).toHaveBeenCalledWith({ slots: [] });
	});

	it("keeps the reservation once Stripe created the trial, whatever fails after", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" } as never);
		vi.mocked(syncSubscriptionToBilling).mockRejectedValueOnce(new Error("sync failed"));
		await expect(startProTrial()).rejects.toThrow(/sync failed/);
		expect(releaseTrial).not.toHaveBeenCalled();
	});
});

// ── getProOffer ──────────────────────────────────────────────────────────────
describe("getProOffer", () => {
	it("offers a 30-day trial to an eligible account", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]); // user flag
		db.queue.push([]); // no live org
		expect(await getProOffer()).toEqual({ kind: "trial", trialDays: 30 });
	});

	it("returns none when billing isn't configured (self-host)", async () => {
		vi.mocked(isStripeConfigured).mockReturnValue(false);
		// Neither rail: no Stripe, and no sales provider (a Paddle instance offers its local trial).
		vi.mocked(isBillingConfigured).mockReturnValueOnce(false);
		expect(await getProOffer()).toEqual({ kind: "none" });
		expect(currentActor).not.toHaveBeenCalled();
	});

	it("returns none once the trial flag is stamped", async () => {
		db.queue.push([{ proTrialConsumedAt: new Date() }]);
		expect(await getProOffer()).toEqual({ kind: "none" });
	});

	it("returns none when the account already owns a live org", async () => {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([{ status: "trialing" }]);
		expect(await getProOffer()).toEqual({ kind: "none" });
	});

	// Decision M12: no trial is offered where no purchase could be made.
	it("returns none while the launch state has no open market, without reading the account", async () => {
		vi.mocked(trialSalesOpen).mockReturnValueOnce(false);
		expect(await getProOffer()).toEqual({ kind: "none" });
		expect(currentActor).not.toHaveBeenCalled();
	});

	it("returns none once the person's trial ceiling is reached", async () => {
		db.queue.push([{ proTrialConsumedAt: null, email: "ada@example.test" }]);
		vi.mocked(personTrialAvailable).mockResolvedValueOnce(false);
		expect(await getProOffer()).toEqual({ kind: "none" });
		expect(personTrialAvailable).toHaveBeenCalledWith("ada@example.test");
	});
});

// ── getCollaborationAccess ───────────────────────────────────────────────────
describe("getCollaborationAccess", () => {
	it("is false for the personal scope without consulting the gate", async () => {
		actor.mockResolvedValue({ orgId: "user-1", userId: "user-1" } as never);
		expect(await getCollaborationAccess()).toEqual({ canInvite: false });
		expect(canOrgInvite).not.toHaveBeenCalled();
	});

	it("delegates to canOrgInvite for a real org", async () => {
		vi.mocked(canOrgInvite).mockResolvedValue(true);
		expect(await getCollaborationAccess()).toEqual({ canInvite: true });
		expect(canOrgInvite).toHaveBeenCalledWith("org-1");
	});
});

// ── isOrgSlugAvailable ───────────────────────────────────────────────────────
describe("isOrgSlugAvailable", () => {
	it("rejects an empty slug", async () => {
		expect(await isOrgSlugAvailable("   ")).toBe(false);
		expect(db.select).not.toHaveBeenCalled();
	});

	it("rejects a reserved console slug without hitting the DB", async () => {
		expect(await isOrgSlugAvailable("dashboard")).toBe(false);
		expect(db.select).not.toHaveBeenCalled();
	});

	it("is available when no org owns the normalized slug", async () => {
		db.queue.push([]); // no row
		expect(await isOrgSlugAvailable("Acme-Co")).toBe(true);
	});

	it("is unavailable when an org already owns the slug", async () => {
		db.queue.push([{ id: "org-x" }]);
		expect(await isOrgSlugAvailable("taken")).toBe(false);
	});
});

// ── createNewOrgSubscriptionIntent (deferred create-org flow) ─────────────────
describe("createNewOrgSubscriptionIntent", () => {
	it("a changed price is a typed refusal, before any customer or subscription is created", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", priceQuote: "price_pro_old" });
		expect(r).toEqual({ kind: "refused", message: expect.stringContaining("The price changed"), priceChanged: true });
		expect(stripe.customers.create).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("mints a bare customer (created_by only) and returns the intent + customer", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_2",
			latest_invoice: { confirmation_secret: { client_secret: "cs_2" } },
		} as never);

		const r = await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "NewCo",
		});

		expect(r).toEqual({
			kind: "intent",
			clientSecret: "cs_2",
			subscriptionId: "sub_2",
			customerId: "cus_new",
			currency: "usd",
			quote: null,
		});
		expect(stripe.customers.create).toHaveBeenCalledWith({
			email: "owner@test.io",
			name: "NewCo",
			metadata: { created_by: "user-1" },
			invoice_settings: { footer: STRIPE_INVOICE_FOOTER },
		});
		const subArgs = stripe.subscriptions.create.mock.calls[0][0];
		expect(subArgs.items).toEqual([{ price: "price_pro", quantity: 1 }]);
		expect(subArgs.metadata).toEqual({ created_by: "user-1" });
		// Card only at launch (lib/billing/card-checkout.ts).
		expect(subArgs.payment_settings).toEqual({
			save_default_payment_method: "on_subscription",
			payment_method_types: ["card"],
		});
	});

	it("reuses a prior customer this actor owns instead of minting a new one", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			id: "cus_prior",
			deleted: false,
			metadata: { created_by: "user-1" },
		} as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_3",
			latest_invoice: { confirmation_secret: { client_secret: "cs_3" } },
		} as never);

		const r = await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "NewCo",
			customerId: "cus_prior",
		});

		expect(r).toMatchObject({ kind: "intent", customerId: "cus_prior" });
		expect(stripe.customers.create).not.toHaveBeenCalled();
	});

	it("mints a fresh customer when the provided one belongs to someone else", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			id: "cus_other",
			deleted: false,
			metadata: { created_by: "intruder" },
		} as never);
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_mine" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_4",
			latest_invoice: { confirmation_secret: { client_secret: "cs_4" } },
		} as never);

		const r = await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "NewCo",
			customerId: "cus_other",
		});

		expect(r).toMatchObject({ kind: "intent", customerId: "cus_mine" });
		expect(stripe.customers.create).toHaveBeenCalled();
	});

	// #5489 review blocker: a prior whose cancel FAILED was minted beside — still `incomplete`, its
	// PaymentIntent confirmable from the old sheet, so the customer could pay both. Its hold now stays
	// `cancel_unproven` (the machine's T3a), which refuses, and remembers it.
	it("a prior whose cancel cannot be proven is refused — nothing new is minted, its record kept", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1" }, "incomplete", "sub_old") as never,
		);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		holdFake.stays = { state: "cancel_unproven", lastPay: "awaiting" };

		await expect(
			createNewOrgSubscriptionIntent("pro" as never, {
				orgName: "NewCo",
				priorSubscriptionId: "sub_old",
			}),
		).resolves.toEqual({ kind: "refused", message: expect.stringMatching(/could not confirm an earlier checkout was closed/) });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
	});

	// #5445 review blocker: `priorSubscriptionId` is the BROWSER's, and a payment Stripe took whose
	// confirmation never reached the page leaves "← Back" and the currency toggle on screen. The old
	// code cancelled whatever id it was handed, with no refund, and deleted its record.
	it("a PAID prior subscription is resumed — never cancelled, its record kept, and nothing new minted", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1" }, "active", "sub_paid") as never,
		);
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(
			setupRow({ subscription_id: "sub_paid", intended_slug: "acme" }),
		);
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		// What a replacement would use, were one minted — so the old code reaches its assertion.
		stripe.customers.retrieve.mockResolvedValue({
			id: "cus_1",
			deleted: false,
			metadata: { created_by: "user-1" },
		} as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		} as never);

		const r = await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "Acme Cloud",
			priorSubscriptionId: "sub_paid",
			customerId: "cus_1",
		});

		expect(r).toMatchObject({
			kind: "resume",
			setup: { subscriptionId: "sub_paid", customerId: "cus_1", paid: true, org: null, slug: "acme" },
		});
		expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_paid", { expand: ["customer"] });
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(stripe.customers.create).not.toHaveBeenCalled();
		expect(recordPendingOrgSetup).not.toHaveBeenCalled();
	});

	// #5455 review blocker: `incomplete` is not "never paid". Stripe keeps a subscription `incomplete`
	// while its first PaymentIntent is `processing`, and until the invoice settles after it succeeded —
	// exactly the window in which a lost confirmation leaves "← Back" and the currency toggle on screen.
	// The previous head cancelled on the status alone and forgot the record: the charge was taken, the
	// subscription cancelled, and the server lost its way back to it.
	it.each(["processing", "succeeded", "requires_capture"])(
		"an incomplete prior whose payment is %s is never cancelled, its record kept, and nothing new minted",
		async (intentStatus) => {
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.subscriptions.retrieve.mockResolvedValue(
				newOrgSub({ created_by: "user-1" }, "incomplete", "sub_inflight"),
			);
			stripe.invoicePayments.list.mockResolvedValue(invoicePayments(intentStatus));
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			stripe.subscriptions.create.mockResolvedValue({
				id: "sub_second",
				latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
			});

			const r = await createNewOrgSubscriptionIntent("pro", {
				orgName: "NewCo",
				priorSubscriptionId: "sub_inflight",
			});

			expect(r).toEqual({ kind: "refused", message: expect.stringMatching(/nothing new was started/) });
			expect(stripe.invoicePayments.list).toHaveBeenCalledWith({
				invoice: "in_sub_inflight",
				limit: 100,
				expand: ["data.payment.payment_intent"],
			});
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		},
	);

	it("an incomplete prior whose invoice payment is settled (`paid`) is never cancelled", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1" }, "incomplete", "sub_settled"),
		);
		stripe.invoicePayments.list.mockResolvedValue({
			has_more: false,
			data: [{ status: "paid", payment: { type: "payment_intent", payment_intent: "pi_1" } }],
		});
		stripe.customers.create.mockResolvedValue({ id: "cus_new" });
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", priorSubscriptionId: "sub_settled" }),
		).resolves.toMatchObject({ kind: "refused" });
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("the sweep of the customer's other incomplete subscriptions keeps one whose payment is processing, and mints nothing beside it", async () => {
		// The customer is reused: one this request mints has nothing on it to sweep (#5989).
		stripe.customers.retrieve.mockResolvedValue({ id: "cus_1", deleted: false, metadata: { created_by: "user-1" } });
		const unpaid = newOrgSub({ created_by: "user-1" }, "incomplete", "sub_unpaid");
		const inflight = newOrgSub({ created_by: "user-1" }, "incomplete", "sub_inflight");
		stripe.subscriptions.list.mockResolvedValue({ data: [unpaid, inflight] });
		stripe.invoicePayments.list.mockImplementation(async (p: { invoice: string }) =>
			invoicePayments(p.invoice === "in_sub_inflight" ? "processing" : "requires_payment_method"),
		);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_1" });

		expect(r).toMatchObject({ kind: "refused" });
		expect(stripe.customers.create).not.toHaveBeenCalled();
		expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_unpaid", {
			cancellation_details: { comment: "alethia:checkout_closed:hold_sub_unpaid" },
		});
		expect(forgetPendingOrgSetup).toHaveBeenCalledTimes(1);
		expect(forgetPendingOrgSetup).toHaveBeenCalledWith("user-1", unpaid, "never_paid");
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("a PAID prior with no setup this user can finish refuses — no second purchase is minted beside it", async () => {
		// Linked to a team the caller is not an owner of: there is nothing of theirs to resume.
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1", organization_id: "org-x" }, "active", "sub_paid"),
		);
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ subscription_id: "sub_paid" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		db.queue.push([]); // the caller owns no org-x
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" });
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		const r = await createNewOrgSubscriptionIntent("pro", {
			orgName: "NewCo",
			priorSubscriptionId: "sub_paid",
		});

		expect(r).toEqual({ kind: "refused", message: expect.stringMatching(/went through/) });
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("a prior subscription someone ELSE minted is ignored — not cancelled, its record untouched", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "intruder" }, "incomplete", "sub_theirs") as never,
		);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_9",
			latest_invoice: { confirmation_secret: { client_secret: "cs_9" } },
		} as never);

		await expect(
			createNewOrgSubscriptionIntent("pro" as never, {
				orgName: "NewCo",
				priorSubscriptionId: "sub_theirs",
			}),
		).resolves.toMatchObject({ kind: "intent", subscriptionId: "sub_9" });
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
	});

	it("a prior subscription that was paid once and is no longer active is left alone", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1" }, "canceled", "sub_was_paid") as never,
		);
		// Its invoice is paid and its setup record names the team it bought: a purchase that finished.
		stripe.invoices.retrieve.mockResolvedValue({ status: "paid" });
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("succeeded"));
		vi.mocked(pendingOrgSetupFor).mockResolvedValue({ created_org_id: "org-bought", linked_at: new Date() } as never);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_10",
			latest_invoice: { confirmation_secret: { client_secret: "cs_10" } },
		} as never);

		await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "NewCo",
			priorSubscriptionId: "sub_was_paid",
		});
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripe.refunds.create).not.toHaveBeenCalled();
		expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).toHaveBeenCalled();
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
	});

	it("an outage reading the prior subscription mints NOTHING — it may be the paid one", async () => {
		stripe.subscriptions.retrieve.mockRejectedValue(new Error("Stripe is unavailable"));
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_12",
			latest_invoice: { confirmation_secret: { client_secret: "cs_12" } },
		} as never);
		await expect(
			createNewOrgSubscriptionIntent("pro" as never, {
				orgName: "NewCo",
				priorSubscriptionId: "sub_old",
			}),
		).rejects.toThrow(/unavailable/);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
	});

	it("drops the records of the dangling incomplete subscriptions it cancels on the customer", async () => {
		// The customer is reused: one this request mints has nothing on it to sweep (#5989).
		stripe.customers.retrieve.mockResolvedValue({ id: "cus_1", deleted: false, metadata: { created_by: "user-1" } });
		const dangling = newOrgSub({ created_by: "user-1" }, "incomplete", "sub_dangling");
		stripe.subscriptions.list.mockResolvedValue({ data: [dangling] } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_11",
			latest_invoice: { confirmation_secret: { client_secret: "cs_11" } },
		} as never);

		await createNewOrgSubscriptionIntent("pro" as never, { orgName: "NewCo", customerId: "cus_1" });
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_dangling", {
			cancellation_details: { comment: "alethia:checkout_closed:hold_sub_dangling" },
		});
		expect(forgetPendingOrgSetup).toHaveBeenCalledWith("user-1", dangling, "never_paid");
	});

	// #5445: the server's record of the setup is written in the SAME call that mints the subscription,
	// before the client holds a secret it could pay with — so a charge is findable by the payer's id
	// with no browser record and no search index.
	it("records the setup (name, chosen slug) before returning anything payable, and drops a replaced one's record", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		const prior = newOrgSub({ created_by: "user-1" }, "incomplete", "sub_old");
		stripe.subscriptions.retrieve.mockResolvedValue(prior as never);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_7",
			latest_invoice: { confirmation_secret: { client_secret: "cs_7" } },
		} as never);

		await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "Acme Cloud",
			slug: "acme",
			priorSubscriptionId: "sub_old",
		});

		expect(recordPendingOrgSetup).toHaveBeenCalledWith({
			userId: "user-1",
			subscriptionId: "sub_7",
			customerId: "cus_new",
			name: "Acme Cloud",
			slug: "acme",
		});
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_old", {
			cancellation_details: { comment: "alethia:checkout_closed:hold_sub_old" },
		});
		expect(forgetPendingOrgSetup).toHaveBeenCalledWith("user-1", prior, "never_paid");
	});

	it("closes the subscription out and returns NOTHING payable when the record cannot be written", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_8",
			latest_invoice: { id: "in_8", confirmation_secret: { client_secret: "cs_8" } },
		} as never);
		vi.mocked(recordPendingOrgSetup).mockRejectedValueOnce(new Error("db down"));

		await expect(
			createNewOrgSubscriptionIntent("pro" as never, { orgName: "Acme Cloud" }),
		).rejects.toThrow(/couldn't start the purchase/i);
		expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_8");
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_8", { cancellation_details: { comment: "alethia:closeout" } });
	});

	it("throws when Stripe returns no invoice secret", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_6",
			latest_invoice: "in_str",
		} as never);
		await expect(
			createNewOrgSubscriptionIntent("pro" as never, { orgName: "NewCo" }),
		).rejects.toThrow(/did not return an invoice/);
	});
	// #5463: the prior was read as never paid, then the customer completed the payment before the
	// cancel landed. Its hold now sees the payment (`payment_in_flight`), keeps the record and refuses.
	it("a prior whose payment starts processing between the read and the cancel keeps its record, and nothing new is minted", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1" }, "incomplete", "sub_racing"),
		);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" });
		holdFake.stays = { state: "payment_in_flight", lastPay: "in_flight" };

		const r = await createNewOrgSubscriptionIntent("pro", {
			orgName: "NewCo",
			priorSubscriptionId: "sub_racing",
		});

		expect(r).toEqual({ kind: "refused", message: expect.stringMatching(/still being processed/) });
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
		// Processing is not refundable yet; the hold refunds it only once it succeeds (T5).
		expect(stripe.refunds.create).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	// #5463: the browser lost the `customerId` while the first purchase's SEPA/ACH payment was still
	// processing. A new customer was minted, the sweep saw only that one, and a second purchase started
	// beside the first. The customer is now taken from the caller's own unfinished setup records.
	it("with no customerId, reuses the customer of the caller's unfinished setup and refuses beside its processing payment", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: ["cus_first"] });
		stripe.customers.retrieve.mockResolvedValue({
			id: "cus_first",
			deleted: false,
			metadata: { created_by: "user-1" },
		});
		stripe.customers.create.mockResolvedValue({ id: "cus_new" });
		stripe.subscriptions.list.mockImplementation(async ({ customer }: { customer: string }) => ({
			data: customer === "cus_first" ? [newOrgSub({ created_by: "user-1" }, "incomplete", "sub_first")] : [],
		}));
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_second",
			latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
		});

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" });

		expect(r).toEqual({ kind: "refused", message: expect.stringMatching(/still being processed/) });
		expect(stripe.customers.create).not.toHaveBeenCalled();
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("with no customerId and nothing in flight, mints on the recorded customer rather than a new one", async () => {
		vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: ["cus_first"] });
		stripe.customers.retrieve.mockResolvedValue({
			id: "cus_first",
			deleted: false,
			metadata: { created_by: "user-1" },
		});
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_2",
			latest_invoice: { confirmation_secret: { client_secret: "cs_2" } },
		});

		await expect(createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" })).resolves.toMatchObject({
			kind: "intent",
			customerId: "cus_first",
		});
		expect(stripe.customers.create).not.toHaveBeenCalled();
	});

	it("sweeps every recorded customer, not only the one passed: a payment settling on an older one refuses", async () => {
		vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: ["cus_older"] });
		stripe.customers.retrieve.mockResolvedValue({
			id: "cus_prior",
			deleted: false,
			metadata: { created_by: "user-1" },
		});
		stripe.subscriptions.list.mockImplementation(async ({ customer }: { customer: string }) => ({
			data: customer === "cus_older" ? [newOrgSub({ created_by: "user-1" }, "incomplete", "sub_older")] : [],
		}));
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_2",
			latest_invoice: { confirmation_secret: { client_secret: "cs_2" } },
		});

		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_prior" }),
		).resolves.toMatchObject({ kind: "refused" });
		expect(stripe.subscriptions.list).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_older" }));
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	// #5463: a prior cancelled by this request whose payment then turns up.
	describe("a payment that turns up after the cancel", () => {
		const opts = { orgName: "NewCo", priorSubscriptionId: "sub_racing" };
		/** The prior reads `incomplete` and unpaid, is cancelled, and then reads `canceled`; every payment read after the first answers `status()`. */
		function raceThen(status: () => string) {
			stripe.subscriptions.retrieve
				.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }, "incomplete", "sub_racing"))
				.mockResolvedValue(newOrgSub({ created_by: "user-1" }, "canceled", "sub_racing"));
			stripe.invoicePayments.list
				.mockResolvedValueOnce(invoicePayments("requires_payment_method"))
				.mockImplementation(async () => invoicePayments(status()));
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			stripe.subscriptions.create.mockResolvedValue({
				id: "sub_second",
				latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
			});
		}

		afterEach(() => {
			vi.unstubAllEnvs();
		});

		// The #5506 gap, FLIPPED (ADR 0002 S8, C1): this used to be refused WITHOUT memory, and the retry —
		// the same prior, now `canceled` — minted once its invoice was voided. The hold remembers now: the
		// retry advances it, it is still `payment_in_flight`, and nothing is minted.
		it("still processing: refused, and the retry is refused too — the hold remembers", async () => {
			raceThen(() => "processing");
			holdFake.stays = { state: "payment_in_flight", lastPay: "in_flight" };

			const first = await createNewOrgSubscriptionIntent("pro", opts);
			expect(first).toEqual({ kind: "refused", message: expect.stringMatching(/still being processed/) });
			expect(first).not.toEqual({ kind: "refused", message: expect.stringMatching(/charged (twice|again)/) });

			await expect(createNewOrgSubscriptionIntent("pro", opts)).resolves.toEqual({
				kind: "refused",
				message: expect.stringMatching(/still being processed/),
			});
			expect(stripe.refunds.create).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("two create-a-team purchases started at once run one after the other under the user's lock", async () => {
			let inside = 0;
			let overlapped = false;
			vi.mocked(unlinkedPendingOrgSetupCustomers).mockImplementation(async () => {
				inside += 1;
				if (inside > 1) overlapped = true;
				return { kind: "all", customers: [] };
			});
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			stripe.subscriptions.create.mockImplementation(async () => ({
				id: "sub_second",
				latest_invoice: { confirmation_secret: { client_secret: "cs_second" } },
			}));
			vi.mocked(recordPendingOrgSetup).mockImplementation(async () => {
				inside -= 1;
			});

			await Promise.all([
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" }),
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" }),
			]);

			expect(overlapped).toBe(false);
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(2);
		});

		it("a refund that has not gone through refuses with its clause, claiming no block and no alert", async () => {
			raceThen(() => "succeeded");
			holdFake.stays = { state: "refund_due", lastPay: "succeeded" };

			const r = await createNewOrgSubscriptionIntent("pro", opts);
			expect(r).toEqual({ kind: "refused", message: expect.stringMatching(/Its refund has not gone through yet/) });
			expect(r).not.toEqual({ kind: "refused", message: expect.stringMatching(/stays blocked|alert/) });
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});
	});
	// #5489 root rule: a prior is replaced only when it is PROVEN ended and its latest invoice voided, or
	// paid and refunded. Each of these was minted beside before #5489.
	describe("the prior subscription is replaced only once it is proven settled", () => {
		const mint = () =>
			stripe.subscriptions.create.mockResolvedValue({
				id: "sub_new",
				latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
			});

		it("a first payment that cannot be read, twice, is refused — not thrown, nothing minted", async () => {
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.subscriptions.retrieve.mockResolvedValue(newOrgSub({ created_by: "user-1" }, "incomplete", "sub_prior"));
			stripe.invoicePayments.list.mockRejectedValue(new Error("Stripe is unavailable"));
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			mint();

			await expect(
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", priorSubscriptionId: "sub_prior" }),
			).resolves.toEqual({ kind: "refused", message: expect.stringMatching(/nothing new was started/) });
			// Twice by `readFirstPayment`, then twice more for the kept subscription's copy.
			expect(stripe.invoicePayments.list).toHaveBeenCalledTimes(4);
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("an incomplete_expired prior still has its open invoice voided before anything is minted", async () => {
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.subscriptions.retrieve.mockResolvedValue(
				newOrgSub({ created_by: "user-1" }, "incomplete_expired", "sub_prior"),
			);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			mint();

			await expect(
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", priorSubscriptionId: "sub_prior" }),
			).resolves.toMatchObject({ kind: "intent", subscriptionId: "sub_new" });
			expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_sub_prior");
			expect(stripe.invoices.voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
				stripe.subscriptions.create.mock.invocationCallOrder[0],
			);
		});

		it("an incomplete_expired prior whose invoice cannot be voided is refused, its record kept", async () => {
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.subscriptions.retrieve.mockResolvedValue(
				newOrgSub({ created_by: "user-1" }, "incomplete_expired", "sub_prior"),
			);
			holdFake.stays = { state: "invoice_payable", lastPay: "awaiting" };
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			mint();

			await expect(
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", priorSubscriptionId: "sub_prior" }),
			).resolves.toEqual({
				kind: "refused",
				message: expect.stringMatching(/could not yet close an earlier checkout's invoice/),
			});
			expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("a canceled prior whose open invoice cannot be voided is refused", async () => {
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.subscriptions.retrieve.mockResolvedValue(newOrgSub({ created_by: "user-1" }, "canceled", "sub_prior"));
			holdFake.stays = { state: "invoice_payable", lastPay: "awaiting" };
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			mint();

			await expect(
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", priorSubscriptionId: "sub_prior" }),
			).resolves.toEqual({
				kind: "refused",
				message: expect.stringMatching(/could not yet close an earlier checkout's invoice/),
			});
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

	});

});

// ── linkSubscriptionToNewOrg ─────────────────────────────────────────────────
describe("linkSubscriptionToNewOrg", () => {
	const input = {
		orgId: "org-1",
		subscriptionId: "sub_1",
		customerId: "cus_1",
	};

	it("stamps the org id on the customer + sub and syncs the billing row", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue({
			id: "sub_1",
			customer: "cus_1",
			metadata: {},
		} as never);
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		} as never);
		db.queue.push([{ name: "LinkedCo" }]);
		const linked = { id: "sub_1", metadata: { organization_id: "org-1" } };
		stripe.subscriptions.update.mockResolvedValue(linked as never);

		await linkSubscriptionToNewOrg(input);

		expect(stripe.customers.update).toHaveBeenCalledWith("cus_1", {
			name: "LinkedCo",
			metadata: { created_by: "user-1", organization_id: "org-1" },
		});
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			metadata: { created_by: "user-1", organization_id: "org-1" },
		});
		expect(syncSubscriptionToBilling).toHaveBeenCalledWith(linked, { replaceCustomer: true });
		expect(markPendingOrgSetupLinked).toHaveBeenCalledWith("user-1", "sub_1", "org-1");
		// #4133: the permission is asked about the org this call NAMED, never about whichever one
		// the session happens to be on. The sheet runs on the current org's page, so those differ by
		// construction for the whole life of this flow.
		expect(authzInOrg).toHaveBeenCalledWith(
			"manage_billing",
			{ type: "billing" },
			input.orgId,
		);
	});

	// #4133 CHANGED WHAT THIS ASKS, and the change is the point. It used to be "the new org must be
	// the ACTIVE one" — a check against the session, which passed only because
	// `setActiveOrganization` had already run. The sheet that calls this is open on the CURRENT
	// org's page, so under a URL-derived tenant that equality is now FALSE for a correct flow. The
	// question is asked of the named org instead: may this caller manage billing in THAT org.
	it("refuses when the caller is not scoped to the org it named", async () => {
		authzInOrg.mockRejectedValue(new Error("not scoped to organization org-1"));
		await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(
			/not scoped to organization/,
		);
	});

	it("refuses when the sub's customer doesn't match", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_OTHER",
			metadata: {},
		} as never);
		await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(
			/does not match the expected customer/,
		);
	});

	it("refuses a sub already linked to a DIFFERENT org", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_1",
			metadata: { organization_id: "org-existing", created_by: "user-1" },
		});
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		});
		await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(
			/already linked/,
		);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
		expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
	});

	// #5445 review: the Stripe writes land BEFORE the billing sync and the payer write, so a failure
	// in either — or a lost response — left a subscription that already named this org, and every
	// retry was refused as "already linked". A charged customer could never finish. The second call
	// for the SAME org must complete the remaining steps instead.
	it("is idempotent for the SAME org: a retry after the Stripe writes landed completes the sync and the payer write", async () => {
		stripe.subscriptions.retrieve.mockResolvedValueOnce({
			id: "sub_1",
			customer: "cus_1",
			metadata: { created_by: "user-1" },
		});
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		});
		db.queue.push([{ name: "LinkedCo" }]);
		const linked = {
			id: "sub_1",
			customer: "cus_1",
			status: "active",
			metadata: { created_by: "user-1", organization_id: "org-1" },
		};
		stripe.subscriptions.update.mockResolvedValue(linked);
		vi.mocked(syncSubscriptionToBilling).mockRejectedValueOnce(new Error("db blip"));
		const payer: { capacity: "organization"; billingCountry: string } = {
			capacity: "organization",
			billingCountry: "de",
		};

		await expect(linkSubscriptionToNewOrg({ ...input, payer })).rejects.toThrow(/db blip/);

		// The retry sees the subscription as Stripe now holds it: linked to org-1.
		stripe.subscriptions.retrieve.mockResolvedValueOnce(linked);
		await expect(linkSubscriptionToNewOrg({ ...input, payer })).resolves.toEqual({ kind: "linked", planState: "active", paymentUrl: null });

		expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
		expect(stripe.customers.update).toHaveBeenCalledTimes(1);
		expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(2);
		expect(syncSubscriptionToBilling).toHaveBeenLastCalledWith(linked, { replaceCustomer: true });
		expect(db.update).toHaveBeenCalledTimes(1);
	});

	it("refuses a same-org link stamped by ANOTHER user", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_1",
			metadata: { organization_id: "org-1", created_by: "intruder" },
		});
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		});
		await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(/already linked/);
	});

	it("refuses when the customer wasn't minted by this actor", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue({
			customer: "cus_1",
			metadata: {},
		});
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "intruder" },
		});
		await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(
			/Not allowed to link/,
		);
	});
});

// ── resolveNewOrgSetup / findUnfinishedNewOrgSetup (#5445) ─────────────────────
/** A setup record as `pending_org_setups` holds it, with `overrides` applied. */
function setupRow(overrides: Partial<PendingOrgSetupRow> = {}): PendingOrgSetupRow {
	return {
		id: "row-1",
		user_id: "user-1",
		subscription_id: "sub_1",
		customer_id: "cus_1",
		intended_name: "Acme Cloud",
		intended_slug: "acme",
		billing: null,
		created_org_id: null,
		creating_at: null,
		linked_at: null,
		declared_at: null,
		closed_at: null,
		closed_reason: null,
		closed_by: null,
		closed_note: null,
		refused_reason: null,
		created_at: new Date("2026-10-03T12:00:00Z"),
		updated_at: new Date("2026-10-03T12:00:00Z"),
		...overrides,
	};
}

/** One page of `unfinishedPendingOrgSetups`: the rows, and the cursor of the next page (null: last). */
function page(
	rows: PendingOrgSetupRow[],
	next: { at: string; id: string } | null = null,
): Awaited<ReturnType<typeof unfinishedPendingOrgSetups>> {
	return { rows, next };
}

/** A Stripe subscription for the new-org flow, customer expanded. */
function newOrgSub(metadata: Record<string, string>, status = "active", id = "sub_1") {
	return {
		id,
		status,
		latest_invoice: `in_${id}`,
		currency: "eur",
		created: 1,
		customer: { id: "cus_1", name: "Acme Cloud", deleted: false },
		metadata,
	};
}

describe("resolveNewOrgSetup", () => {
	const ids = { subscriptionId: "sub_1", customerId: "cus_1" };
	const billing = {
		name: "Acme GmbH",
		line1: "Hauptstr. 1",
		city: "Berlin",
		postalCode: "10115",
		country: "DE",
		taxType: "eu_vat" as const,
		taxValue: "DE123456789",
		useAsPrimary: true,
	};

	it("answers from the setup record: the org it names, the chosen slug and the typed billing details", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(newOrgSub({ created_by: "user-1" }));
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ billing }));
		vi.mocked(findSetupOrg).mockResolvedValue({ id: "org-first", slug: "acme" });
		db.queue.push([]);

		await expect(resolveNewOrgSetup(ids)).resolves.toEqual({
			subscriptionId: "sub_1",
			customerId: "cus_1",
			paid: true,
			planState: "active",
			paymentUrl: null,
			hold: null,
			besideLivePlan: null,
			ended: null,
			org: { id: "org-first", slug: "acme" },
			linked: false,
			declared: false,
			name: "Acme Cloud",
			slug: "acme",
			billing,
			currency: "eur",
		});
		expect(findSetupOrg).toHaveBeenCalledWith(expect.objectContaining({ subscription_id: "sub_1" }), "user-1");
	});

	it("reports a linked, declared setup from the subscription and the billing row", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1", organization_id: "org-first" }),
		);
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ created_org_id: "org-first" }));
		vi.mocked(findSetupOrg).mockResolvedValue({ id: "org-first", slug: "acme-cloud" });
		db.queue.push([{ payerCapacity: "organization", authorityAttestation: "CTO" }]);
		await expect(resolveNewOrgSetup(ids)).resolves.toMatchObject({
			org: { id: "org-first" },
			linked: true,
			declared: true,
		});
		// Closed by the subscription too, so a record with no created_org_id (a backfilled legacy one)
		// is closed as well (#5445 review).
		expect(markPendingOrgSetupDeclared).toHaveBeenCalledWith("user-1", "org-first", "sub_1");
	});

	it("answers null for a subscription minted for someone else — a tampered record learns nothing and touches no record", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(newOrgSub({ created_by: "intruder" }));
		await expect(resolveNewOrgSetup(ids)).resolves.toBeNull();
		expect(pendingOrgSetupFor).not.toHaveBeenCalled();
		expect(recordPendingOrgSetup).not.toHaveBeenCalled();
		expect(db.select).not.toHaveBeenCalled();
	});

	it("answers null when the subscription is linked to an org the caller does not own", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1", organization_id: "org-theirs" }),
		);
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow());
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		db.queue.push([]);
		await expect(resolveNewOrgSetup(ids)).resolves.toBeNull();
	});

	it("backfills a record for a subscription minted before records existed (created_by is the caller's)", async () => {
		stripe.subscriptions.retrieve.mockResolvedValue(newOrgSub({ created_by: "user-1" }));
		vi.mocked(pendingOrgSetupFor)
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(setupRow({ intended_slug: "acme-cloud" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);

		await expect(resolveNewOrgSetup(ids)).resolves.toMatchObject({ org: null, slug: "acme-cloud" });
		expect(recordPendingOrgSetup).toHaveBeenCalledWith({
			userId: "user-1",
			subscriptionId: "sub_1",
			customerId: "cus_1",
			name: "Acme Cloud",
			slug: "acme-cloud",
		});
	});

	it("answers null for a customer id that does not match, and for a subscription Stripe does not have", async () => {
		stripe.subscriptions.retrieve.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }));
		await expect(
			resolveNewOrgSetup({ subscriptionId: "sub_1", customerId: "cus_OTHER" }),
		).resolves.toBeNull();
		stripe.subscriptions.retrieve.mockRejectedValueOnce(
			Object.assign(new Error("No such subscription"), { code: "resource_missing" }),
		);
		await expect(resolveNewOrgSetup(ids)).resolves.toBeNull();
	});

	it("throws an outage rather than reporting it as 'nothing to resume'", async () => {
		stripe.subscriptions.retrieve.mockRejectedValue(new Error("Stripe is unavailable"));
		await expect(resolveNewOrgSetup(ids)).rejects.toThrow(/unavailable/);
	});
});

describe("findUnfinishedNewOrgSetup", () => {
	/** Stripe's search, which indexes a new subscription about a minute late — here, not at all. */
	let search: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		search = vi.fn().mockResolvedValue({ data: [] });
		Object.assign(stripe.subscriptions, { search });
	});

	// The case the review named: the customer pays, the tab crashes, and they reopen Create a team
	// within the minute Stripe's search has not indexed the subscription yet. Against 49030b809 this
	// answered null (the search found nothing) and the sheet offered a SECOND purchase.
	it("a charge made a second ago is found from the caller's own record by a direct read — no search, so no indexing lag", async () => {
		vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(page([setupRow({ subscription_id: "sub_now" })]));
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ subscription_id: "sub_now" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		stripe.subscriptions.retrieve.mockResolvedValue(
			newOrgSub({ created_by: "user-1" }, "active", "sub_now"),
		);

		await expect(findUnfinishedNewOrgSetup()).resolves.toMatchObject({
			subscriptionId: "sub_now",
			customerId: "cus_1",
			paid: true,
			linked: false,
		});
		expect(unfinishedPendingOrgSetups).toHaveBeenCalledWith("user-1", 10, undefined);
		expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_now", { expand: ["customer"] });
		expect(search).not.toHaveBeenCalled();
	});

	it("skips an unpaid record, drops an expired-unpaid one, KEEPS a cancelled and a missing one, and returns the paid one", async () => {
		vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(
			page([
				setupRow({ subscription_id: "sub_unpaid" }),
				setupRow({ subscription_id: "sub_dead" }),
				setupRow({ subscription_id: "sub_cancelled" }),
				setupRow({ subscription_id: "sub_missing" }),
				setupRow({ subscription_id: "sub_paid" }),
			]),
		);
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ subscription_id: "sub_paid" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		const dead = newOrgSub({ created_by: "user-1" }, "incomplete_expired", "sub_dead");
		stripe.subscriptions.retrieve
			.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }, "incomplete", "sub_unpaid"))
			.mockResolvedValueOnce(dead)
			// Cancelled after it was paid, for all this can tell — its record is the way back to it.
			.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }, "canceled", "sub_cancelled"))
			.mockRejectedValueOnce(Object.assign(new Error("No such subscription"), { code: "resource_missing" }))
			.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }, "active", "sub_paid"));

		await expect(findUnfinishedNewOrgSetup()).resolves.toMatchObject({ subscriptionId: "sub_paid" });
		expect(forgetPendingOrgSetup).toHaveBeenCalledTimes(1);
		expect(forgetPendingOrgSetup).toHaveBeenCalledWith("user-1", dead, "never_paid");
	});

	// #5455 advisory: records that are dead for good (cancelled after payment, or missing at Stripe) are
	// kept, and the previous head read only the newest 10 — so ten of them hid an older unfinished PAID
	// setup, and the search fallback skipped it as "seen". It is read past them now.
	it("reads past a full page of dead records to an older unfinished paid one", async () => {
		const dead = Array.from({ length: 10 }, (_, i) => setupRow({ subscription_id: `sub_dead_${i}` }));
		const cursor = { at: "2026-10-03 12:00:00.123456+00", id: "row-dead-9" };
		vi.mocked(unfinishedPendingOrgSetups)
			.mockResolvedValueOnce(page(dead, cursor))
			.mockResolvedValueOnce(page([setupRow({ subscription_id: "sub_old_paid" })]));
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ subscription_id: "sub_old_paid" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		stripe.subscriptions.retrieve.mockImplementation(async (id: string) =>
			newOrgSub({ created_by: "user-1" }, id === "sub_old_paid" ? "active" : "canceled", id),
		);

		await expect(findUnfinishedNewOrgSetup()).resolves.toMatchObject({ subscriptionId: "sub_old_paid", paid: true });
		expect(unfinishedPendingOrgSetups).toHaveBeenNthCalledWith(2, "user-1", 10, cursor);
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
	});

	it("with no record, falls back to the search for a legacy PAID, UNLINKED subscription and backfills its record", async () => {
		vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(page([]));
		search.mockResolvedValue({
			data: [
				{ ...newOrgSub({ created_by: "user-1", organization_id: "org-x" }, "active", "sub_linked"), created: 3 },
				{ ...newOrgSub({ created_by: "user-1" }, "incomplete", "sub_unpaid"), created: 2 },
				{ ...newOrgSub({ created_by: "user-1" }, "active", "sub_legacy"), created: 1 },
			],
		});
		vi.mocked(pendingOrgSetupFor)
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(setupRow({ subscription_id: "sub_legacy", intended_slug: "acme-cloud" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);

		await expect(findUnfinishedNewOrgSetup()).resolves.toMatchObject({
			subscriptionId: "sub_legacy",
			org: null,
		});
		expect(search).toHaveBeenCalledWith(
			expect.objectContaining({ query: "metadata['created_by']:'user-1'" }),
		);
		expect(recordPendingOrgSetup).toHaveBeenCalledWith(
			expect.objectContaining({ userId: "user-1", subscriptionId: "sub_legacy" }),
		);
	});

	it("answers null on a deployment without Stripe — nothing was ever paid there — without reading anything", async () => {
		vi.mocked(isStripeConfigured).mockReturnValue(false);
		await expect(findUnfinishedNewOrgSetup()).resolves.toBeNull();
		expect(unfinishedPendingOrgSetups).not.toHaveBeenCalled();
	});

	it("throws when Stripe cannot be read, rather than answering 'nothing unfinished'", async () => {
		vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(page([setupRow()]));
		stripe.subscriptions.retrieve.mockRejectedValue(new Error("Stripe is unavailable"));
		await expect(findUnfinishedNewOrgSetup()).rejects.toThrow(/unavailable/);
	});

	// #5463: the lookup paged with OFFSET while it deleted expired records, so every drop shifted the
	// later rows back and the next OFFSET window skipped as many of them. Here three of the first ten are
	// dropped, and the paid setup is the eleventh record — the one an OFFSET of 10 jumped over.
	it("a record dropped on one page does not make the next page skip a row", async () => {
		const store = Array.from({ length: 12 }, (_, i) =>
			setupRow({
				id: `row-${i}`,
				subscription_id: i < 3 ? `sub_expired_${i}` : i === 10 ? "sub_paid_old" : `sub_cancelled_${i}`,
				created_at: new Date(Date.UTC(2026, 9, 3, 12, 0, 59 - i)),
			}),
		);
		vi.mocked(unfinishedPendingOrgSetups).mockImplementation(async (_userId, limit = 10, after) => {
			const rows = store
				.filter((r) => !after || r.created_at.getTime() < Date.parse(after.at))
				.slice(0, limit);
			const last = rows.at(-1);
			return {
				rows,
				next: rows.length === limit && last ? { at: last.created_at.toISOString(), id: last.id } : null,
			};
		});
		vi.mocked(forgetPendingOrgSetup).mockImplementation(async (_userId, sub) => {
			const at = store.findIndex((r) => r.subscription_id === sub.id);
			if (at >= 0) store.splice(at, 1);
			return true;
		});
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ subscription_id: "sub_paid_old" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		stripe.subscriptions.retrieve.mockImplementation(async (id: string) =>
			newOrgSub(
				{ created_by: "user-1" },
				id.startsWith("sub_expired") ? "incomplete_expired" : id === "sub_paid_old" ? "active" : "canceled",
				id,
			),
		);

		await expect(findUnfinishedNewOrgSetup()).resolves.toMatchObject({ subscriptionId: "sub_paid_old", paid: true });
		expect(forgetPendingOrgSetup).toHaveBeenCalledTimes(3);
	});

	// #5463: one expired record whose payments Stripe could not return threw the whole lookup, so the
	// customer got no recovery state at all — not even the paid setup listed after it.
	it("an expired record whose payments cannot be read is skipped and kept; the lookup still finds the paid one", async () => {
		vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(
			page([setupRow({ subscription_id: "sub_expired" }), setupRow({ subscription_id: "sub_paid" })]),
		);
		vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ subscription_id: "sub_paid" }));
		vi.mocked(findSetupOrg).mockResolvedValue(null);
		stripe.subscriptions.retrieve
			.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }, "incomplete_expired", "sub_expired"))
			.mockResolvedValueOnce(newOrgSub({ created_by: "user-1" }, "active", "sub_paid"));
		stripe.invoicePayments.list.mockRejectedValue(new Error("Stripe is unavailable"));

		await expect(findUnfinishedNewOrgSetup()).resolves.toMatchObject({ subscriptionId: "sub_paid" });
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
	});

	it("never reports an older team that is already linked", async () => {
		vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(page([]));
		search.mockResolvedValue({
			data: [newOrgSub({ created_by: "user-1", organization_id: "org-legacy" }, "active", "sub_legacy")],
		});
		await expect(findUnfinishedNewOrgSetup()).resolves.toBeNull();
		expect(pendingOrgSetupFor).not.toHaveBeenCalled();
	});
});

describe("saveNewOrgSetupDetails", () => {
	it("validates and saves the slug and billing details on the CALLER's record only", async () => {
		const billing = {
			name: "Acme GmbH",
			line1: "Hauptstr. 1",
			city: "Berlin",
			postalCode: "10115",
			country: "DE",
			taxType: "eu_vat",
			taxValue: "DE123456789",
			useAsPrimary: true,
		};
		await expect(
			saveNewOrgSetupDetails({ subscriptionId: "sub_1", slug: "acme", billing }),
		).resolves.toEqual({ ok: true });
		expect(savePendingOrgSetupDetails).toHaveBeenCalledWith("user-1", "sub_1", {
			slug: "acme",
			billing,
		});
	});

	// #5445 review: one field over its cap used to throw the WHOLE call, and the caller swallowed it —
	// the record kept neither the slug nor the tax id, and nothing said so.
	it("an over-cap billing field never drops the slug, and is RETURNED by name rather than thrown away", async () => {
		const billing = {
			name: "Acme GmbH",
			line1: "x".repeat(201),
			city: "Berlin",
			postalCode: "10115",
			country: "DE",
			taxType: "eu_vat",
			taxValue: "DE123456789",
			useAsPrimary: true,
		};
		const r = await saveNewOrgSetupDetails({ subscriptionId: "sub_1", slug: "acme", billing });
		expect(r).toEqual({ ok: false, refused: [{ field: "line1", message: expect.any(String) }] });
		expect(savePendingOrgSetupDetails).toHaveBeenCalledWith("user-1", "sub_1", {
			slug: "acme",
			billing: null,
		});
	});

	it("a slug no form accepts never drops the billing details", async () => {
		const billing = {
			name: "Acme GmbH",
			line1: "Hauptstr. 1",
			city: "Berlin",
			postalCode: "10115",
			country: "DE",
			taxType: "eu_vat",
			taxValue: "DE123456789",
			useAsPrimary: true,
		};
		const r = await saveNewOrgSetupDetails({ subscriptionId: "sub_1", slug: "Not A Slug", billing });
		expect(r).toMatchObject({ ok: false, refused: [{ field: "slug" }] });
		expect(savePendingOrgSetupDetails).toHaveBeenCalledWith("user-1", "sub_1", {
			slug: null,
			billing,
		});
	});

	it("saves nothing when neither part is valid, and says which", async () => {
		const r = await saveNewOrgSetupDetails({
			subscriptionId: "sub_1",
			slug: "Not A Slug",
			billing: { taxType: "x" },
		});
		expect(r.ok).toBe(false);
		expect(savePendingOrgSetupDetails).not.toHaveBeenCalled();
	});
});

// ── attachTaxIdToCustomer / setCustomerBillingAddress (pre-org, created_by-gated)
describe("attachTaxIdToCustomer", () => {
	it("replaces existing tax ids with the new one", async () => {
		// A Bulgarian customer: the one EU country whose VAT number may be recorded today (#7324).
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
			address: { country: "BG" },
		} as never);
		stripe.customers.listTaxIds.mockResolvedValue({
			data: [{ id: "txi_old" }],
		} as never);

		const r = await attachTaxIdToCustomer({
			customerId: "cus_1",
			type: "eu_vat" as never,
			value: "  BG123456789  ",
		});

		expect(r).toEqual({ ok: true });
		expect(stripe.customers.deleteTaxId).toHaveBeenCalledWith("cus_1", "txi_old");
		expect(stripe.customers.createTaxId).toHaveBeenCalledWith("cus_1", {
			type: "eu_vat",
			value: "BG123456789", // trimmed
		});
	});

	it("refuses an EU VAT number for a non-BG EU customer, and writes nothing (#7324)", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
			address: { country: "DE" },
		} as never);

		await expect(
			attachTaxIdToCustomer({ customerId: "cus_1", type: "eu_vat" as never, value: "DE123456789" }),
		).rejects.toThrow(/complimentary Early Access/);
		expect(stripe.customers.deleteTaxId).not.toHaveBeenCalled();
		expect(stripe.customers.createTaxId).not.toHaveBeenCalled();
	});

	it("refuses an EU VAT number when the customer has no country on file (#7324)", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		} as never);

		await expect(
			attachTaxIdToCustomer({ customerId: "cus_1", type: "eu_vat" as never, value: "BG123456789" }),
		).rejects.toThrow(/EU billing country/);
		expect(stripe.customers.createTaxId).not.toHaveBeenCalled();
	});

	it("clears tax ids when given a blank value (no create)", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		} as never);
		stripe.customers.listTaxIds.mockResolvedValue({
			data: [{ id: "txi_old" }],
		} as never);

		await attachTaxIdToCustomer({
			customerId: "cus_1",
			type: "eu_vat" as never,
			value: "   ",
		});
		expect(stripe.customers.deleteTaxId).toHaveBeenCalledWith("cus_1", "txi_old");
		expect(stripe.customers.createTaxId).not.toHaveBeenCalled();
	});

	it("refuses a customer owned by another actor", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "intruder" },
		} as never);
		await expect(
			attachTaxIdToCustomer({
				customerId: "cus_1",
				type: "eu_vat" as never,
				value: "DE1",
			}),
		).rejects.toThrow(/Not allowed to set a tax id/);
	});
});

describe("setCustomerBillingAddress", () => {
	it("maps the address onto the Stripe customer", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "user-1" },
		} as never);

		const r = await setCustomerBillingAddress({
			customerId: "cus_1",
			address: {
				name: "Jane Co",
				line1: "1 St",
				line2: "Apt 2",
				city: "Berlin",
				state: "BE",
				postalCode: "10115",
				country: "DE",
			},
		});

		expect(r).toEqual({ ok: true });
		expect(stripe.customers.update).toHaveBeenCalledWith("cus_1", {
			name: "Jane Co",
			address: {
				line1: "1 St",
				line2: "Apt 2",
				city: "Berlin",
				state: "BE",
				postal_code: "10115", // mapped from postalCode
				country: "DE",
			},
		});
	});

	it("refuses a customer owned by another actor", async () => {
		stripe.customers.retrieve.mockResolvedValue({
			deleted: false,
			metadata: { created_by: "intruder" },
		} as never);
		await expect(
			setCustomerBillingAddress({
				customerId: "cus_1",
				address: {
					name: "X",
					line1: "1",
					city: "B",
					postalCode: "1",
					country: "DE",
				},
			}),
		).rejects.toThrow(/Not allowed to set an address/);
	});
});

// ── createCreditPackIntent ───────────────────────────────────────────────────
describe("createCreditPackIntent", () => {
	it("creates an invoiced credit pack for the pack's real price + credits", async () => {
		// Packs are paid-tier-only, so the org carries a live AI subscription.
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
		} as never);
		stripe.invoices.create.mockResolvedValue({ id: "in_1" } as never);
		stripe.invoiceItems.create.mockResolvedValue({} as never);
		stripe.invoices.finalizeInvoice.mockResolvedValue({
			id: "in_1",
			confirmation_secret: { client_secret: "ics_1" },
		} as never);

		const r = await createCreditPackIntent("m"); // 20,000 credits / 5900 cents (real catalog)

		expect(r).toEqual({ clientSecret: "ics_1", invoiceId: "in_1", quote: null });
		expect(stripe.invoices.create).toHaveBeenCalledWith({
			customer: "cus_1",
			currency: "usd",
			collection_method: "charge_automatically",
			auto_advance: false,
			description: "20,000 AI credits",
			// Card only at launch (lib/billing/card-checkout.ts).
			payment_settings: { payment_method_types: ["card"] },
			metadata: {
				organization_id: "org-1",
				user_id: "user-1",
				product_type: "ai_credits",
				credits: "20000",
			},
		});
		expect(stripe.invoiceItems.create).toHaveBeenCalledWith({
			customer: "cus_1",
			invoice: "in_1",
			amount: 5900,
			currency: "usd",
			description: "20,000 AI credits",
			metadata: {
				organization_id: "org-1",
				user_id: "user-1",
				product_type: "ai_credits",
				credits: "20000",
			},
		});
		expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledWith("in_1", {
			expand: ["confirmation_secret"],
		});
	});

	// "EUR in the EU, USD everywhere else" (ruling 2026-12-29): a pack is an ad-hoc invoice line, so
	// an organization billed from the EU is invoiced its EUR amount with no Stripe price to provision.
	it("invoices an organization billed from the EU in euros, at the pack's EUR amount", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
			billingCountry: "DE",
		} as never);
		stripe.invoices.create.mockResolvedValue({ id: "in_1" } as never);
		stripe.invoiceItems.create.mockResolvedValue({} as never);
		stripe.invoices.finalizeInvoice.mockResolvedValue({
			id: "in_1",
			confirmation_secret: { client_secret: "ics_1" },
		} as never);

		await createCreditPackIntent("m");

		expect(stripe.invoices.create.mock.calls[0][0]).toMatchObject({ currency: "eur" });
		expect(stripe.invoiceItems.create.mock.calls[0][0]).toMatchObject({ amount: 5300, currency: "eur" });
	});

	it("with Stripe Tax on: automatic tax on the invoice, the line tax-exclusive for every buyer", async () => {
		vi.mocked(isStripeTaxEnabled).mockReturnValue(true);
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
		} as never);
		stripe.invoices.create.mockResolvedValue({ id: "in_1" } as never);
		stripe.invoiceItems.create.mockResolvedValue({} as never);
		stripe.invoices.finalizeInvoice.mockResolvedValue({
			id: "in_1",
			confirmation_secret: { client_secret: "ics_1" },
		} as never);

		// The default payer is a US business.
		await createCreditPackIntent("m");
		expect(stripe.invoices.create.mock.calls[0][0]).toMatchObject({ automatic_tax: { enabled: true } });
		expect(stripe.invoiceItems.create.mock.calls[0][0]).toMatchObject({ tax_behavior: "exclusive" });

		vi.mocked(preparePaidOrder).mockResolvedValueOnce({
			...US_BUSINESS_PAYER,
			capacity: "consumer",
			billingCountry: "BG",
		});
		await createCreditPackIntent("m", { immediateStart: IMMEDIATE_START_CONSENT });
		expect(stripe.invoices.create.mock.calls[1][0]).toMatchObject({ automatic_tax: { enabled: true } });
		expect(stripe.invoiceItems.create.mock.calls[1][0]).toMatchObject({ tax_behavior: "exclusive" });
	});

	it("rejects an unknown pack id", async () => {
		orgBilling.mockResolvedValue({
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
		} as never);
		await expect(createCreditPackIntent("xxl")).rejects.toThrow(
			/Unknown credit pack/,
		);
		expect(stripe.invoices.create).not.toHaveBeenCalled();
	});

	it("refuses the personal scope", async () => {
		authz.mockResolvedValue({ orgId: "user-1", userId: "user-1" } as never);
		await expect(createCreditPackIntent("m")).rejects.toThrow(
			/Create an organization/,
		);
	});

	it("refuses the free AI tier (packs top up a paid plan)", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never); // no AI sub → ai_free
		await expect(createCreditPackIntent("m")).rejects.toThrow(/paid AI plans/);
		expect(stripe.invoices.create).not.toHaveBeenCalled();
	});

	it("throws when Stripe returns no client secret", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			aiTier: "ai_max",
			aiSubscriptionStatus: "active",
		} as never);
		stripe.invoices.create.mockResolvedValue({ id: "in_1" } as never);
		stripe.invoiceItems.create.mockResolvedValue({} as never);
		stripe.invoices.finalizeInvoice.mockResolvedValue({
			id: "in_1",
			confirmation_secret: { client_secret: null },
		} as never);
		await expect(createCreditPackIntent("s")).rejects.toThrow(
			/did not return a payment client secret/,
		);
	});
});

// ── createSetupIntent ────────────────────────────────────────────────────────
describe("createSetupIntent", () => {
	it("creates an off-session card SetupIntent", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.create.mockResolvedValue({
			client_secret: "seti_cs",
		} as never);

		expect(await createSetupIntent()).toEqual({ clientSecret: "seti_cs" });
		expect(stripe.setupIntents.create).toHaveBeenCalledWith({
			customer: "cus_1",
			usage: "off_session",
			payment_method_types: ["card"],
			// The saved card is what every future OFF-SESSION renewal charges, so authentication is
			// requested at setup — the one moment the cardholder is present to complete it (#2372).
			payment_method_options: {
				card: { request_three_d_secure: "automatic" },
			},
		});
	});

	it("refuses the personal scope", async () => {
		authz.mockResolvedValue({ orgId: "user-1", userId: "user-1" } as never);
		await expect(createSetupIntent()).rejects.toThrow(/Create an organization/);
	});
});

// ── the add-card form is not a billing change; the saved card is (#6733) ─────
describe("add-card activity", () => {
	beforeEach(() => claimed.clear());

	it("opening the form records nothing: the SetupIntent is authorized WITHOUT an activity row", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.create.mockResolvedValue({ client_secret: "seti_cs" } as never);

		await createSetupIntent();
		// The deferred check — a deny is recorded by it, an allow is left to the save.
		expect(vi.mocked(authorizeDeferred)).toHaveBeenCalledWith("manage_billing", { type: "billing" });
		expect(vi.mocked(recordAllowed)).not.toHaveBeenCalled();
	});

	it("saving the card records exactly one 'added a payment method'", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.retrieve.mockResolvedValue({ customer: "cus_1", status: "succeeded" } as never);

		expect(await confirmCardSaved("seti_1")).toEqual({ ok: true });
		expect(stripe.setupIntents.retrieve).toHaveBeenCalledWith("seti_1");
		expect(vi.mocked(recordAllowed)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(recordAllowed)).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1" }),
			"manage_billing",
			{ type: "billing" },
			{ recordAs: "add_payment_method" },
		);
	});

	it("is idempotent per SetupIntent: the inline save and the redirect landing record ONE row", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.retrieve.mockResolvedValue({ customer: "cus_1", status: "succeeded" } as never);

		expect(await confirmCardSaved("seti_1")).toEqual({ ok: true });
		expect(await confirmCardSaved("seti_1")).toEqual({ ok: true });
		expect(vi.mocked(recordAllowed)).toHaveBeenCalledTimes(1);
		// A different card is its own save.
		await confirmCardSaved("seti_2");
		expect(vi.mocked(recordAllowed)).toHaveBeenCalledTimes(2);
	});

	it("records nothing for a SetupIntent that was never confirmed (the form closed)", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.retrieve.mockResolvedValue({
			customer: "cus_1",
			status: "requires_payment_method",
		} as never);

		await expect(confirmCardSaved("seti_1")).rejects.toThrow(/not been saved/);
		expect(vi.mocked(recordAllowed)).not.toHaveBeenCalled();
	});

	it("records nothing for another org's SetupIntent", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.retrieve.mockResolvedValue({ customer: "cus_other", status: "succeeded" } as never);

		await expect(confirmCardSaved("seti_1")).rejects.toThrow(/not found/);
		expect(vi.mocked(recordAllowed)).not.toHaveBeenCalled();
	});
});

// ── the paid-conversion gate, un-mocked at the boundary ─────────────────────
describe("the eligibility gate is really in the path", () => {
	// The gate is mocked OPEN for every test above so they can assert Stripe orchestration. That is
	// only safe while something proves the actions still consult it. The coverage test does that
	// structurally; this does it behaviourally — when the gate refuses, the action must refuse too,
	// and must refuse BEFORE Stripe is touched.
	it("refuses a conversion the eligibility gate declines, without calling Stripe", async () => {
		vi.mocked(assertOrgPaidConversionAllowed).mockRejectedValueOnce(
			new Error("Alethia is not yet able to sell to customers in this country"),
		);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);

		await expect(createCheckoutSession("pro")).rejects.toThrow(
			/not yet able to sell/,
		);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it("throws when Stripe returns no setup secret", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.setupIntents.create.mockResolvedValue({
			client_secret: null,
		} as never);
		await expect(createSetupIntent()).rejects.toThrow(
			/did not return a setup client secret/,
		);
	});
});

// ── listPaymentMethods ───────────────────────────────────────────────────────
describe("listPaymentMethods", () => {
	it("returns [] when there's no Stripe customer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		expect(await listPaymentMethods()).toEqual([]);
		expect(stripe.paymentMethods.list).not.toHaveBeenCalled();
	});

	it("maps cards and flags the default (string default ref)", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.customers.retrieve.mockResolvedValue({
			invoice_settings: { default_payment_method: "pm_def" },
		} as never);
		stripe.paymentMethods.list.mockResolvedValue({
			data: [
				{
					id: "pm_def",
					card: { brand: "visa", last4: "4242", exp_month: 5, exp_year: 2030 },
				},
				{ id: "pm_2", card: { brand: "amex", last4: "0005", exp_month: 1, exp_year: 2029 } },
			],
		} as never);

		const r = await listPaymentMethods();
		expect(r).toEqual([
			{ id: "pm_def", brand: "visa", last4: "4242", expMonth: 5, expYear: 2030, isDefault: true, backupRank: null },
			{ id: "pm_2", brand: "amex", last4: "0005", expMonth: 1, expYear: 2029, isDefault: false, backupRank: null },
		]);
	});

	it("resolves the default when the ref is an expanded object", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.customers.retrieve.mockResolvedValue({
			invoice_settings: { default_payment_method: { id: "pm_obj" } },
		} as never);
		stripe.paymentMethods.list.mockResolvedValue({
			data: [{ id: "pm_obj", card: { brand: "visa", last4: "1111", exp_month: 2, exp_year: 2031 } }],
		} as never);

		expect((await listPaymentMethods())[0].isDefault).toBe(true);
	});
});

// ── setDefaultPaymentMethod ──────────────────────────────────────────────────
describe("setDefaultPaymentMethod", () => {
	it("throws when there's no billing account", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		await expect(setDefaultPaymentMethod("pm_1")).rejects.toThrow(
			/No billing account/,
		);
	});

	it("updates the customer + active subscription default", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			stripeSubscriptionId: "sub_1",
			billingCountry: "BG",
		} as never);
		// The card must belong to this org's customer — otherwise one org could promote another's
		// card by id (#2372).
		stripe.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_1",
			billing_details: { address: { country: "BG" } },
		} as never);

		expect(await setDefaultPaymentMethod("pm_1")).toEqual({ ok: true });
		expect(stripe.customers.update).toHaveBeenCalledWith("cus_1", {
			invoice_settings: { default_payment_method: "pm_1" },
		});
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			default_payment_method: "pm_1",
		});
	});

	it("skips the subscription update when there's no sub", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			stripeSubscriptionId: null,
			billingCountry: "BG",
		} as never);
		stripe.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_1",
			billing_details: { address: { country: "BG" } },
		} as never);
		await setDefaultPaymentMethod("pm_1");
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});
});

// ── detachPaymentMethod ──────────────────────────────────────────────────────
describe("detachPaymentMethod", () => {
	it("throws when there's no billing account", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		await expect(detachPaymentMethod("pm_1")).rejects.toThrow(/No billing account/);
	});

	it("refuses a card belonging to a different customer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_OTHER",
		} as never);
		await expect(detachPaymentMethod("pm_1")).rejects.toThrow(
			/Payment method not found/,
		);
		expect(stripe.paymentMethods.detach).not.toHaveBeenCalled();
	});

	it("detaches a card owned by the active org's customer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.paymentMethods.retrieve.mockResolvedValue({
			customer: "cus_1",
		} as never);
		expect(await detachPaymentMethod("pm_1")).toEqual({ ok: true });
		expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_1");
	});
});

// ── cancel / resume subscription ─────────────────────────────────────────────
describe("cancelSubscription / resumeSubscription", () => {
	it("cancelSubscription throws when there's no active subscription", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: null } as never);
		await expect(cancelSubscription()).rejects.toThrow(/No active subscription/);
	});

	it("cancelSubscription schedules cancel at period end", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		expect(await cancelSubscription()).toEqual({ ok: true });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			cancel_at_period_end: true,
		});
	});

	it("resumeSubscription clears the pending cancel", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		expect(await resumeSubscription()).toEqual({ ok: true });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			cancel_at_period_end: false,
		});
	});
});

// ── changeSubscriptionPlan ───────────────────────────────────────────────────
describe("changeSubscriptionPlan", () => {
	// planForPriceId is set per test below; put the module default back so no later test inherits it.
	afterEach(() => {
		vi.mocked(planForPriceId).mockImplementation(() => null);
	});

	it("a changed AI price is a typed refusal, with nothing minted; the shown one is charged", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		expect(await createAiSubscriptionIntent("ai_plus", { priceQuote: "price_ai_plus_old" })).toEqual({
			error: expect.stringContaining("The price changed"),
			priceChanged: true,
		});
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_ai",
			latest_invoice: { confirmation_secret: { client_secret: "cs_ai" } },
		} as never);
		await createAiSubscriptionIntent("ai_plus", { priceQuote: "price_ai_plus" });
		expect(stripe.subscriptions.create.mock.calls[0]?.[0].items).toEqual([{ price: "price_ai_plus", quantity: 1 }]);
	});

	it("a changed price refuses the plan change before the subscription is touched", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		await expect(changeSubscriptionPlan("pro", "price_pro_old")).rejects.toBeInstanceOf(PriceChangedError);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it("swaps only the flat item (prorated) when no meter is configured", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.retrieve.mockResolvedValue({
			items: { data: [{ id: "si_flat", price: { id: "price_pro" } }] },
		} as never);

		expect(await changeSubscriptionPlan("enterprise" as never)).toEqual({
			ok: true,
		});
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			items: [{ id: "si_flat", price: "price_enterprise" }],
			proration_behavior: "create_prorations",
		});
	});

	it("swaps both the flat AND the existing metered item when meters are configured", async () => {
		vi.mocked(meterPriceIdForPlan).mockImplementation((p: string) =>
			p === "pro" ? "meter_pro" : "meter_ent",
		);
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.retrieve.mockResolvedValue({
			items: {
				data: [
					{ id: "si_flat", price: { id: "price_pro" } },
					{ id: "si_meter", price: { id: "meter_pro" } },
				],
			},
		} as never);

		await changeSubscriptionPlan("enterprise" as never);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			items: [
				{ id: "si_flat", price: "price_enterprise" },
				{ id: "si_meter", price: "meter_ent" },
			],
			proration_behavior: "create_prorations",
		});
	});

	it("recognises an EARLIER meter price by its tag or usage type, not only today's env id", async () => {
		vi.mocked(meterPriceIdForPlan).mockImplementation((p: string) =>
			p === "pro" ? "meter_pro" : "meter_ent",
		);
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		for (const oldMeter of [
			{ id: "meter_pro_previous", metadata: { alethia_line: "runner_minutes" } },
			{ id: "meter_pro_previous", recurring: { usage_type: "metered" } },
		]) {
			stripe.subscriptions.update.mockClear();
			stripe.subscriptions.retrieve.mockResolvedValue({
				items: {
					data: [
						{ id: "si_meter", price: oldMeter },
						{ id: "si_flat", price: { id: "price_pro_previous", metadata: { alethia_line: "pro" } } },
					],
				},
			} as never);

			await changeSubscriptionPlan("enterprise" as never);
			expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
				items: [
					{ id: "si_flat", price: "price_enterprise" },
					{ id: "si_meter", price: "meter_ent" },
				],
				proration_behavior: "create_prorations",
			});
		}
	});

	it("refuses, writing nothing, a subscription with two meter lines rather than leaving one on its old price", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.update.mockClear();
		stripe.subscriptions.retrieve.mockResolvedValue({
			items: {
				data: [
					{ id: "si_flat", price: { id: "price_pro" } },
					{ id: "si_m1", price: { id: "meter_a", recurring: { usage_type: "metered" } } },
					{ id: "si_m2", price: { id: "meter_b", metadata: { alethia_line: "runner_minutes" } } },
				],
			},
		} as never);
		await expect(changeSubscriptionPlan("enterprise" as never)).rejects.toThrow(/more than one runner-minutes line/);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it("a flat price mis-tagged runner_minutes leaves no plan line: refused, nothing written", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.update.mockClear();
		stripe.subscriptions.retrieve.mockResolvedValue({
			items: { data: [{ id: "si_flat", price: { id: "price_pro", metadata: { alethia_line: "runner_minutes" } } }] },
		} as never);
		await expect(changeSubscriptionPlan("enterprise" as never)).rejects.toThrow(/no plan line item/);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it("an untagged licensed item whose id is a configured meter id is the meter (the env fallback)", async () => {
		vi.mocked(meterPriceIdForPlan).mockImplementation((p: string) => (p === "pro" ? "meter_pro" : "meter_ent"));
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.update.mockClear();
		stripe.subscriptions.retrieve.mockResolvedValue({
			items: {
				data: [
					{ id: "si_meter", price: { id: "meter_pro", recurring: { usage_type: "licensed" } } },
					{ id: "si_flat", price: { id: "price_pro" } },
				],
			},
		} as never);
		await changeSubscriptionPlan("enterprise" as never);
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			items: [
				{ id: "si_flat", price: "price_enterprise" },
				{ id: "si_meter", price: "meter_ent" },
			],
			proration_behavior: "create_prorations",
		});
	});

	it("refuses an upgrade while the Stripe subscription is trialing, with the trial's end date (#8128)", async () => {
		vi.mocked(planForPriceId).mockImplementation((id: string) => (id === "price_pro" ? "pro" : null));
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.retrieve.mockResolvedValue({
			status: "trialing",
			trial_end: Date.UTC(2026, 11, 15, 10) / 1000,
			items: { data: [{ id: "si_flat", price: { id: "price_pro" } }] },
		} as never);

		await expect(changeSubscriptionPlan("enterprise" as never)).rejects.toMatchObject({
			kind: "conflict",
			message: "You can upgrade or add seats after your trial ends on 15 Dec 2026.",
		});
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it("refuses an upgrade in trial without a date when Stripe reports no trial_end, and when the current price is unknown", async () => {
		vi.mocked(planForPriceId).mockImplementation(() => null);
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.retrieve.mockResolvedValue({
			status: "trialing",
			trial_end: null,
			items: { data: [{ id: "si_flat", price: { id: "price_unknown" } }] },
		} as never);

		await expect(changeSubscriptionPlan("pro" as never)).rejects.toMatchObject({
			kind: "conflict",
			message: "You can upgrade or add seats after your trial ends.",
		});
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});

	it("makes a downgrade or a same-plan change in trial without proration", async () => {
		vi.mocked(planForPriceId).mockImplementation((id: string) =>
			id === "price_pro" ? "pro" : id === "price_enterprise" ? "enterprise" : null,
		);
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		for (const [from, to] of [["enterprise", "pro"], ["pro", "pro"]] as const) {
			stripe.subscriptions.update.mockClear();
			stripe.subscriptions.retrieve.mockResolvedValue({
				status: "trialing",
				trial_end: Date.UTC(2026, 11, 15) / 1000,
				items: { data: [{ id: "si_flat", price: { id: `price_${from}` } }] },
			} as never);
			expect(await changeSubscriptionPlan(to)).toEqual({ ok: true });
			expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
				items: [{ id: "si_flat", price: `price_${to}` }],
				proration_behavior: "none",
			});
		}
	});

	it("reads a custom-priced Enterprise line by its metadata.plan, so a move to Pro in trial is a downgrade", async () => {
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.retrieve.mockResolvedValue({
			status: "trialing",
			trial_end: Date.UTC(2026, 11, 15) / 1000,
			metadata: { plan: "enterprise" },
			items: { data: [{ id: "si_flat", price: { id: "price_custom_ent" } }] },
		} as never);
		expect(await changeSubscriptionPlan("pro" as never)).toEqual({ ok: true });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			items: [{ id: "si_flat", price: "price_pro" }],
			proration_behavior: "none",
		});
	});

	it("still prorates the same upgrade on a subscription that is not trialing", async () => {
		vi.mocked(planForPriceId).mockImplementation((id: string) => (id === "price_pro" ? "pro" : null));
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		stripe.subscriptions.retrieve.mockResolvedValue({
			status: "active",
			trial_end: null,
			items: { data: [{ id: "si_flat", price: { id: "price_pro" } }] },
		} as never);

		expect(await changeSubscriptionPlan("enterprise" as never)).toEqual({ ok: true });
		expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
			items: [{ id: "si_flat", price: "price_enterprise" }],
			proration_behavior: "create_prorations",
		});
	});

	it("throws when the subscription has no plan line item", async () => {
		vi.mocked(meterPriceIdForPlan).mockImplementation((p: string) =>
			p === "pro" ? "meter_pro" : undefined,
		);
		orgBilling.mockResolvedValue({ stripeSubscriptionId: "sub_1" } as never);
		// Every item is a recognised meter → no flat item found.
		stripe.subscriptions.retrieve.mockResolvedValue({
			items: { data: [{ id: "si_meter", price: { id: "meter_pro" } }] },
		} as never);

		await expect(changeSubscriptionPlan("enterprise" as never)).rejects.toThrow(
			/no plan line item/,
		);
		expect(stripe.subscriptions.update).not.toHaveBeenCalled();
	});
});

// ── listInvoices ─────────────────────────────────────────────────────────────
describe("listInvoices", () => {
	it("returns [] when the org has no mirrored invoices", async () => {
		orgInvoicesList.mockResolvedValue([]);
		expect(await listInvoices()).toEqual([]);
		// Reads the local table for the active org — no Stripe call.
		expect(orgInvoicesList).toHaveBeenCalledWith("org-1", {});
		expect(stripe.invoices.list).not.toHaveBeenCalled();
	});

	it("maps locally-mirrored invoice rows to the UI shape and forwards filters", async () => {
		const paidAt = new Date("2026-07-01T00:00:00.000Z");
		const periodStart = new Date("2026-06-01T00:00:00.000Z");
		const periodEnd = new Date("2026-07-01T00:00:00.000Z");
		orgInvoicesList.mockResolvedValue([
			{
				id: "uuid-1",
				organizationId: "org-1",
				stripeInvoiceId: "in_1",
				stripeCustomerId: "cus_1",
				number: "ALE-001",
				status: "paid",
				amountTotal: 2000,
				currency: "usd",
				periodStart,
				periodEnd,
				description: "Team plan",
				pdfKey: "org-1/in_1.pdf",
				hostedInvoiceUrl: "https://hosted",
				facturaStatus: "issued",
				paidAt,
				createdAt: paidAt,
				updatedAt: paidAt,
			},
		] as never);

		const r = await listInvoices({ status: ["paid"] });
		expect(orgInvoicesList).toHaveBeenCalledWith("org-1", { status: ["paid"] });
		expect(r).toEqual([
			{
				id: "uuid-1",
				number: "ALE-001",
				total: 2000,
				currency: "usd",
				status: "paid",
				paidAt: paidAt.toISOString(),
				periodStart: periodStart.toISOString(),
				periodEnd: periodEnd.toISOString(),
				description: "Team plan",
				facturaIssued: true,
				document: "issued",
			},
		]);
		// Stripe's hosted page is never handed to the UI, even beside an issued фактура (#7341).
		expect(r[0]).not.toHaveProperty("hostedInvoiceUrl");
	});

	// EA-7c (#7341): only OUR issued фактура is a document. Each row below would have counted as
	// "has a PDF" before — by its hosted URL, or by a pdf_key from before the фактура pipeline.
	// Only a row whose фактура is actually on its way reads "being issued"; one with no фактура status
	// (this deployment issues none, or it predates the pipeline) never gets one, so it reads `none`.
	it.each([
		["pending, with only Stripe's hosted URL", "pending", null, "https://hosted", "being_issued"],
		["failed, awaiting an operator", "failed", null, null, "being_issued"],
		["mirrored before the фактура pipeline, with only a hosted URL", null, null, "https://hosted", "none"],
		["mirrored before the фактура pipeline, with a captured Stripe PDF", null, "org-1/in_9.pdf", "https://hosted", "none"],
		["marked issued but with no stored PDF", "issued", null, "https://hosted", "being_issued"],
	])("reads a row %s as not issued, with no number", async (_label, facturaStatus, pdfKey, hostedInvoiceUrl, document) => {
		const paidAt = new Date("2026-07-01T00:00:00.000Z");
		orgInvoicesList.mockResolvedValue([
			{
				id: "uuid-9",
				organizationId: "org-1",
				stripeInvoiceId: "in_9",
				stripeCustomerId: "cus_1",
				number: "OQDLWV3B-0031",
				status: "paid",
				amountTotal: 2000,
				currency: "usd",
				periodStart: null,
				periodEnd: null,
				description: null,
				pdfKey,
				hostedInvoiceUrl,
				facturaStatus,
				paidAt,
				createdAt: paidAt,
				updatedAt: paidAt,
			},
		] as never);
		const [row] = await listInvoices();
		expect(row.facturaIssued).toBe(false);
		expect(row.document).toBe(document);
		expect(row.number).toBeNull();
		expect(row).not.toHaveProperty("hostedInvoiceUrl");
	});

	it("marks facturaIssued false when there is neither a stored PDF nor a hosted URL", async () => {
		const paidAt = new Date("2026-07-01T00:00:00.000Z");
		orgInvoicesList.mockResolvedValue([
			{
				id: "uuid-2",
				organizationId: "org-1",
				stripeInvoiceId: "in_2",
				stripeCustomerId: "cus_1",
				number: null,
				status: "void",
				amountTotal: 0,
				currency: "usd",
				periodStart: null,
				periodEnd: null,
				description: null,
				pdfKey: null,
				hostedInvoiceUrl: null,
				paidAt,
				createdAt: paidAt,
				updatedAt: paidAt,
			},
		] as never);
		const [row] = await listInvoices();
		expect(row.facturaIssued).toBe(false);
		expect(row.periodStart).toBeNull();
	});

	// #3731. Every assertion above ran with `isStripeConfigured` mocked TRUE, so none of them could
	// see the defect: both invoice reads also called `requireHostedBilling()`, which throws when
	// STRIPE_SECRET_KEY is unset — every self-managed install and every sandbox env. The UI
	// conformance audit hit it as `500 POST …/~/settings/billing/invoices`. Nothing here touches
	// Stripe: the rows come from the mirrored `invoice` table this deployment already owns.
	it("still reads the mirrored table when Stripe is NOT configured", async () => {
		vi.mocked(isStripeConfigured).mockReturnValue(false);
		orgInvoicesList.mockResolvedValue([]);

		await expect(listInvoices({})).resolves.toEqual([]);
		expect(orgInvoicesList).toHaveBeenCalledWith("org-1", {});
		expect(stripe.invoices.list).not.toHaveBeenCalled();
	});
});

// ── listTransactions (charge → transaction mapping) ──────────────────────────
describe("listTransactions", () => {
	it("returns [] without a customer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		expect(await listTransactions()).toEqual([]);
	});

	it("normalizes a succeeded card charge to a paid transaction", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.charges.list.mockResolvedValue({
			data: [
				{
					id: "ch_1",
					description: null,
					status: "succeeded",
					amount: 2000,
					amount_refunded: 0,
					refunded: false,
					currency: "usd",
					created: 1_700_000_000,
					payment_method_details: { card: { brand: "visa", last4: "4242" } },
				},
			],
		} as never);

		const [t] = await listTransactions();
		expect(t).toEqual({
			id: "ch_1",
			description: "Subscription payment", // fallback
			status: "paid",
			amount: 2000,
			currency: "usd",
			created: new Date(1_700_000_000 * 1000).toISOString(),
			method: "visa ···· 4242",
		});
	});

	it("normalizes a refund to a negative refunded transaction", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.charges.list.mockResolvedValue({
			data: [
				{
					id: "ch_2",
					description: "Pack",
					status: "succeeded",
					amount: 2000,
					amount_refunded: 500,
					refunded: false,
					currency: "usd",
					created: 1_700_000_000,
					payment_method_details: null,
				},
			],
		} as never);

		const [t] = await listTransactions();
		expect(t.status).toBe("refunded");
		expect(t.amount).toBe(-500);
		expect(t.method).toBeNull();
	});

	it("maps a failed charge to a failed transaction", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.charges.list.mockResolvedValue({
			data: [
				{
					id: "ch_3",
					description: "x",
					status: "failed",
					amount: 1000,
					amount_refunded: 0,
					refunded: false,
					currency: "usd",
					created: 1_700_000_000,
				},
			],
		} as never);
		expect((await listTransactions())[0].status).toBe("failed");
	});
});

// ── getPlanHistory ───────────────────────────────────────────────────────────
describe("getPlanHistory", () => {
	it("returns [] for the personal scope", async () => {
		authz.mockResolvedValue({ orgId: "user-1", userId: "user-1" } as never);
		expect(await getPlanHistory()).toEqual([]);
	});

	it("returns [] when the org row is missing", async () => {
		db.queue.push([]); // organization select
		expect(await getPlanHistory()).toEqual([]);
	});

	it("emits a current paid-plan entry (newest first) for a live sub", async () => {
		db.queue.push([
			{ name: "Acme", createdAt: new Date("2026-01-01T00:00:00.000Z") },
		]);
		orgBilling.mockResolvedValue({
			plan: "pro",
			status: "active",
			// A live SUBSCRIPTION: without one, a period end in the past is an expired grant (Hobby).
			stripeSubscriptionId: "sub_1",
			paddleSubscriptionId: null,
			currentPeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
		} as never);

		const r = await getPlanHistory();
		expect(r).toHaveLength(2);
		expect(r[0].current).toBe(true); // newest first → the plan entry
		expect(r[0].title).toMatch(/plan/i);
		expect(r[1].title).toBe("Organization created");
		expect(r[1].current).toBe(false);
	});

	// Page looks 31 Dec: the Pro entry vanished during past due, and a backdated period start listed
	// "On the Pro plan" before "Organization created".
	it("keeps the plan entry during past due, and never dates it before the organization existed", async () => {
		db.queue.push([{ name: "Acme", createdAt: new Date("2026-12-31T00:00:00.000Z") }]);
		orgBilling.mockResolvedValue({
			plan: "pro",
			status: "past_due",
			stripeSubscriptionId: "sub_1",
			paddleSubscriptionId: null,
			currentPeriodStart: new Date("2026-12-13T00:00:00.000Z"),
			currentPeriodEnd: null,
		} as never);

		const r = await getPlanHistory();
		expect(r).toHaveLength(2);
		const plan = r.find((e) => /plan/i.test(e.title) && e.title !== "Organization created");
		expect(plan?.when).toBe("2026-12-31T00:00:00.000Z");
		expect(r[0]).toBe(plan); // the plan entry is where the org stands now
	});

	it("marks the 'created' entry current when there's no live paid plan", async () => {
		db.queue.push([
			{ name: "Acme", createdAt: new Date("2026-01-01T00:00:00.000Z") },
		]);
		orgBilling.mockResolvedValue({ plan: "community", status: "none" } as never);

		const r = await getPlanHistory();
		expect(r).toHaveLength(1);
		expect(r[0].title).toBe("Organization created");
		expect(r[0].current).toBe(true);
	});
});

// ── getBillingDetails ────────────────────────────────────────────────────────
describe("getBillingDetails", () => {
	it("returns null without a customer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		expect(await getBillingDetails()).toBeNull();
	});

	it("returns null when the customer was deleted", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.customers.retrieve.mockResolvedValue({ deleted: true } as never);
		expect(await getBillingDetails()).toBeNull();
	});

	it("maps the customer's contact + address + first tax id", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.customers.retrieve.mockResolvedValue({
			name: "Acme",
			email: "ap@acme.io",
			address: {
				line1: "1 St",
				line2: null,
				city: "Berlin",
				state: null,
				postal_code: "10115",
				country: "DE",
			},
		} as never);
		stripe.customers.listTaxIds.mockResolvedValue({
			data: [{ value: "DE123" }],
		} as never);

		expect(await getBillingDetails()).toEqual({
			name: "Acme",
			email: "ap@acme.io",
			line1: "1 St",
			line2: "",
			city: "Berlin",
			state: "",
			postalCode: "10115",
			country: "DE",
			taxId: "DE123",
		});
	});
});

// ── updateBillingAddress / saveTaxId (org-scoped) ────────────────────────────
describe("updateBillingAddress", () => {
	it("throws without a billing account", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		await expect(
			updateBillingAddress({
				name: "X",
				line1: "1",
				city: "B",
				postalCode: "1",
				country: "DE",
			}),
		).rejects.toThrow(/No billing account/);
	});

	it("writes the mapped address to the org's customer", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		await updateBillingAddress({
			name: "Acme",
			line1: "1 St",
			city: "Berlin",
			postalCode: "10115",
			country: "DE",
		});
		expect(stripe.customers.update).toHaveBeenCalledWith("cus_1", {
			name: "Acme",
			address: {
				line1: "1 St",
				line2: undefined,
				city: "Berlin",
				state: undefined,
				postal_code: "10115",
				country: "DE",
			},
		});
	});
});

describe("saveTaxId", () => {
	it("throws without a billing account", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		await expect(saveTaxId("eu_vat" as never, "DE1")).rejects.toThrow(
			/No billing account/,
		);
	});

	it("replaces existing tax ids with the trimmed value", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "BG",
			vatIdStatus: "given",
		} as never);
		stripe.customers.listTaxIds.mockResolvedValue({
			data: [{ id: "txi_a" }, { id: "txi_b" }],
		} as never);

		await saveTaxId("eu_vat" as never, "  BG999999999  ");
		expect(stripe.customers.deleteTaxId).toHaveBeenCalledTimes(2);
		expect(stripe.customers.createTaxId).toHaveBeenCalledWith("cus_1", {
			type: "eu_vat",
			value: "BG999999999",
		});
	});

	it("refuses an EU VAT number for a non-BG EU organization, and writes nothing (#7324)", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", billingCountry: "DE" } as never);

		await expect(saveTaxId("eu_vat" as never, "DE123456789")).rejects.toThrow(
			/complimentary Early Access/,
		);
		expect(stripe.customers.deleteTaxId).not.toHaveBeenCalled();
		expect(stripe.customers.createTaxId).not.toHaveBeenCalled();
	});

	it("records no VAT number for an organization that declared it has none (#7324)", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "GB",
			vatIdStatus: "not_given",
		} as never);

		await expect(saveTaxId("gb_vat" as never, "GB123456789")).rejects.toThrow(/no VAT number/);
		expect(stripe.customers.createTaxId).not.toHaveBeenCalled();
	});

	it("clears tax ids when given a blank value", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.customers.listTaxIds.mockResolvedValue({
			data: [{ id: "txi_a" }],
		} as never);

		await saveTaxId("eu_vat" as never, "   ");
		expect(stripe.customers.deleteTaxId).toHaveBeenCalledWith("cus_1", "txi_a");
		expect(stripe.customers.createTaxId).not.toHaveBeenCalled();
	});
});

// ── createBillingPortalSession ───────────────────────────────────────────────
describe("createBillingPortalSession", () => {
	it("throws when there's no customer yet", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: null } as never);
		await expect(createBillingPortalSession()).rejects.toThrow(
			/No billing account yet/,
		);
	});

	it("opens the portal with the configured return url", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		stripe.billingPortal.sessions.create.mockResolvedValue({
			url: "https://portal.test",
		} as never);

		expect(await createBillingPortalSession()).toEqual({
			url: "https://portal.test",
		});
		expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
			customer: "cus_1",
			return_url: "https://app.test/dashboard/settings/billing",
			// The interface language (tests/setup.ts resolves every request to English).
			locale: "en",
		});
	});
});

// ── #5522: what the link reports about the plan ─────────────────────────────
// The sheet used to say "Subscription active" after every paid setup. The link now returns the plan
// state it read from the subscription it just linked; each case below returned nothing on dev.
describe("linkSubscriptionToNewOrg — the plan state it reports (#5522)", () => {
	const input = { orgId: "org-1", subscriptionId: "sub_1", customerId: "cus_1" };

	/** Arranges a link whose `subscriptions.update` returns the subscription in `status`. */
	function linkReturns(status: string): void {
		stripe.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", customer: "cus_1", metadata: {} });
		stripe.customers.retrieve.mockResolvedValue({ deleted: false, metadata: { created_by: "user-1" } });
		db.queue.push([{ name: "LinkedCo" }]);
		stripe.subscriptions.update.mockResolvedValue({
			id: "sub_1",
			status,
			latest_invoice: "in_1",
			metadata: { organization_id: "org-1", created_by: "user-1" },
		});
	}

	it("an active subscription reports active, without reading its payments", async () => {
		linkReturns("active");
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "active", paymentUrl: null });
		expect(stripe.invoicePayments.list).not.toHaveBeenCalled();
	});

	it("an incomplete subscription whose payment succeeded reports processing", async () => {
		linkReturns("incomplete");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("succeeded"));
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "processing", paymentUrl: null });
	});

	it("an incomplete subscription whose payment is still in flight reports confirming, not processing", async () => {
		linkReturns("incomplete");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "confirming", paymentUrl: null });
		linkReturns("incomplete");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("requires_capture"));
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "confirming", paymentUrl: null });
	});

	it("an incomplete subscription whose payment awaits the bank reports action needed, with Stripe's page for the open invoice", async () => {
		linkReturns("incomplete");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("requires_action"));
		stripe.invoices.retrieve.mockResolvedValue({
			status: "open",
			hosted_invoice_url: "https://invoice.stripe.com/i/acct_1/test_inv",
		});
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({
			kind: "linked",
			planState: "action_needed",
			paymentUrl: "https://invoice.stripe.com/i/acct_1/test_inv",
		});
		expect(stripe.invoices.retrieve).toHaveBeenCalledWith("in_1");
	});

	it("action needed carries no page unless its host is exactly invoice.stripe.com over https", async () => {
		for (const url of [
			"https://evil.example/i/acct_1/test_inv",
			"https://invoice.stripe.com.evil.example/i",
			"http://invoice.stripe.com/i/acct_1/test_inv",
			"https://invoice.stripe.com:8443/i",
			"not a url",
		]) {
			linkReturns("incomplete");
			stripe.invoicePayments.list.mockResolvedValue(invoicePayments("requires_payment_method"));
			stripe.invoices.retrieve.mockResolvedValueOnce({ status: "open", hosted_invoice_url: url });
			await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({
				kind: "linked",
				planState: "action_needed",
				paymentUrl: null,
			});
		}
	});

	it("action needed carries no page when the invoice is no longer open, or its page is not https", async () => {
		linkReturns("incomplete");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("requires_action"));
		stripe.invoices.retrieve.mockResolvedValueOnce({ status: "void", hosted_invoice_url: "https://invoice.stripe.com/x" });
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "action_needed", paymentUrl: null });
		linkReturns("incomplete");
		stripe.invoices.retrieve.mockResolvedValueOnce({ status: "open", hosted_invoice_url: "javascript:alert(1)" });
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "action_needed", paymentUrl: null });
	});

	it("a subscription closed before it was paid reports not charged", async () => {
		linkReturns("canceled");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("requires_payment_method"));
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "not_charged", paymentUrl: null });
	});

	it("a closed subscription whose payment went through reports not active, never not charged", async () => {
		linkReturns("canceled");
		stripe.invoicePayments.list.mockResolvedValue(invoicePayments("succeeded"));
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "not_active", paymentUrl: null });
	});

	it("a payments read that fails does not fail the link, and reports unconfirmed — never processing", async () => {
		linkReturns("incomplete");
		stripe.invoicePayments.list.mockRejectedValue(new Error("Stripe is unavailable"));
		await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "unconfirmed", paymentUrl: null });
		expect(markPendingOrgSetupLinked).toHaveBeenCalledWith("user-1", "sub_1", "org-1");
	});
});

// ── ADR 0002 S1 (#5714): the refused link, the open-setup guard, and every exit from it ────────────
//
// THE LIVE DOUBLE-CHARGE WINDOW ON dev. The create-a-team sheet creates the org BEFORE it links the
// paid subscription X to it. If the link failed once, the org's own billing could mint a plan Y (or a
// trial, or a Checkout) beside X, and the retried link ignored its refused sync, marked the setup
// linked and reported "active" — X then renewed beside Y with nothing alerted. Each case below is
// named for ADR 0002's case catalogue (§6) and fails on dev: there the link returns a bare plan report,
// no guard reads open setups, and no closer exists.
describe("ADR 0002 S1 (#5714)", () => {
	let info: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		info = vi.spyOn(console, "info").mockImplementation(() => undefined);
	});

	afterEach(() => {
		info.mockRestore();
		vi.unstubAllEnvs();
	});

	/** Opts this test into the REAL setup closer (lib/billing/pending-org-setup.ts `settleOpenSetup`). */
	async function useRealCloser(): Promise<void> {
		const actual = await vi.importActual<typeof import("@/lib/billing/pending-org-setup")>(
			"@/lib/billing/pending-org-setup",
		);
		vi.mocked(settleOpenSetup).mockImplementation(actual.settleOpenSetup);
	}

	/** The real closer, called directly. */
	async function realCloser(): Promise<typeof import("@/lib/billing/pending-org-setup")["settleOpenSetup"]> {
		const actual = await vi.importActual<typeof import("@/lib/billing/pending-org-setup")>(
			"@/lib/billing/pending-org-setup",
		);
		return actual.settleOpenSetup;
	}

	/** The stable event names logged so far (structured lines on console.info). */
	function events(): string[] {
		const names: string[] = [];
		for (const call of info.mock.calls) {
			try {
				const parsed: unknown = JSON.parse(String(call[0]));
				const name = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "event") : null;
				if (typeof name === "string") names.push(name);
			} catch {
				// not a structured line
			}
		}
		return names;
	}

	/** user-1's OPEN setup for sub_x, whose org is org-1. */
	function openRow(overrides: Partial<PendingOrgSetupRow> = {}): PendingOrgSetupRow {
		return setupRow({ subscription_id: "sub_x", customer_id: "cus_x", created_org_id: "org-1", ...overrides });
	}

	/** X as Stripe returns it. Default metadata: minted by user-1, never linked (the link threw first). */
	function subX(status: string, metadata: Record<string, string> = { created_by: "user-1" }) {
		return { id: "sub_x", status, customer: "cus_x", latest_invoice: "in_x", currency: "eur", items: { data: [] }, metadata };
	}

	/** The org's billing row naming `subscriptionId` in `status`. */
	function rowNames(subscriptionId: string, status: string) {
		return { stripeCustomerId: "cus_1", stripeSubscriptionId: subscriptionId, status } as never;
	}

	/** A mint that succeeds, for the flows the guard lets through. */
	function mintSucceeds(): void {
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_new",
			latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
		} as never);
	}

	const CREATOR_REFUSAL = /^Your paid setup for this organization has not finished, so a plan cannot be started here yet\. Open Create an organization to see where it stands, or contact support at /;
	const TRY_AGAIN = "We could not check this organization's earlier paid setup just now, so a plan cannot be started yet. Try again in a few minutes.";

	describe("C81 — the org's own purchase flows refuse while its paid setup is open", () => {
		beforeEach(async () => {
			await useRealCloser();
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			// X is live and not linked in Stripe: no reader can close or adopt it.
			stripe.subscriptions.retrieve.mockResolvedValue(subX("active"));
		});

		it("createSubscriptionIntent refuses, and mints nothing", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			const r = await createSubscriptionIntent("pro");
			expect(r).toEqual({ error: expect.stringMatching(CREATOR_REFUSAL) });
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(stripe.customers.create).not.toHaveBeenCalled();
			expect(openPendingOrgSetupsForOrg).toHaveBeenCalledWith("org-1");
		});

		it("createCheckoutSession refuses, and opens no Checkout", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			stripe.checkout.sessions.create.mockResolvedValue({ url: "https://checkout.test" } as never);
			await expect(createCheckoutSession("pro")).rejects.toThrow(CREATOR_REFUSAL);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		});

		it("startProTrial refuses, and starts no trial", async () => {
			db.queue.push([{ proTrialConsumedAt: null }]);
			db.queue.push([]);
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			await expect(startProTrial()).rejects.toThrow(CREATOR_REFUSAL);
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
		});

		it("createAiSubscriptionIntent is not gated: an AI price cannot take the plan row", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			mintSucceeds();
			await expect(createAiSubscriptionIntent("ai_plus")).resolves.toMatchObject({ clientSecret: "cs_new" });
			expect(openPendingOrgSetupsForOrg).not.toHaveBeenCalled();
			// Card only at launch, as on every mint the Payment Element confirms (lib/billing/card-checkout.ts).
			expect(stripe.subscriptions.create.mock.calls[0]?.[0].payment_settings).toEqual({
				save_default_payment_method: "on_subscription",
				payment_method_types: ["card"],
			});
		});

		it("a setup already closed, or already linked, refuses nothing", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			for (const done of [{ closed_at: new Date() }, { linked_at: new Date() }]) {
				vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValueOnce([openRow(done)]);
				await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_new" });
			}
			expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
		});
	});

	describe("C89 — the guard's message depends on who is buying", () => {
		beforeEach(async () => {
			await useRealCloser();
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			stripe.subscriptions.retrieve.mockResolvedValue(subX("active"));
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
		});

		it("the creator is sent to Create an organization or support", async () => {
			const r = await createSubscriptionIntent("pro");
			expect(r).toEqual({ error: expect.stringMatching(CREATOR_REFUSAL) });
		});

		it("a co-owner is told who started it and offered support — never told to finish it, and shown nothing else of the row", async () => {
			authz.mockResolvedValue({ orgId: "org-1", userId: "user-2" } as never);
			db.queue.push([{ name: "Ada Lovelace", email: "ada@example.test", username: null }]);
			const r = await createSubscriptionIntent("pro");
			if (!("error" in r)) throw new Error("expected a refusal");
			expect(r.error).toBe(
				"Ada Lovelace started paying for this organization's plan and it is still being set up, so a plan cannot be started here yet. Ask them, or contact support at support@alethialabs.io.",
			);
			// The co-owner's copy never says "finish" or "finished", in any form (#5715 review): the setup
			// is the creator's to complete, so the word is only ever misread as something to do here.
			expect(r.error).not.toMatch(/finish/i);
			for (const column of ["sub_x", "cus_x", "Acme Cloud", "acme", "user-1"]) {
				expect(r.error).not.toContain(column);
			}
		});

		it("a creator who has left the org reads as another member", async () => {
			authz.mockResolvedValue({ orgId: "org-1", userId: "user-2" } as never);
			db.queue.push([]);
			const r = await createSubscriptionIntent("pro");
			expect(r).toEqual({
				error: expect.stringMatching(/^Another member of this organization started paying for this organization's plan/),
			});
		});
	});

	describe("C87 — an ended X closes its setup wherever it is read", () => {
		it("resolveNewOrgSetup closes the setup of an expired X whose org exists, before it answers", async () => {
			await useRealCloser();
			stripe.subscriptions.retrieve.mockResolvedValue(subX("incomplete_expired"));
			vi.mocked(pendingOrgSetupFor).mockResolvedValue(openRow());
			vi.mocked(findSetupOrg).mockResolvedValue({ id: "org-1", slug: "acme" });
			db.queue.push([{ now: new Date() }]); // the database's clock, read before the closer (S10b)
			db.queue.push([openRow({ closed_at: new Date(), closed_reason: "ended" })]); // the close CAS
			db.queue.push([]); // the declaration read
			await expect(resolveNewOrgSetup({ subscriptionId: "sub_x", customerId: "cus_x" })).resolves.toMatchObject({
				subscriptionId: "sub_x",
			});
			expect(db.sets).toEqual([expect.objectContaining({ closed_reason: "ended", closed_at: expect.any(Date) })]);
			expect(events()).toEqual(["billing.pending_org_setup.closed"]);
		});

		it("findUnfinishedNewOrgSetup closes an expired X's setup that has an org — on dev it was skipped and kept open for good", async () => {
			await useRealCloser();
			vi.mocked(unfinishedPendingOrgSetups).mockResolvedValue(page([openRow()]));
			stripe.subscriptions.retrieve.mockResolvedValue(subX("incomplete_expired"));
			vi.mocked(forgetPendingOrgSetup).mockResolvedValue(true); // it deletes nothing: the row has an org
			db.queue.push([openRow({ closed_at: new Date() })]);
			Object.assign(stripe.subscriptions, { search: vi.fn().mockResolvedValue({ data: [] }) });
			await expect(findUnfinishedNewOrgSetup()).resolves.toBeNull();
			expect(db.sets).toEqual([expect.objectContaining({ closed_reason: "ended" })]);
		});

		it("a co-owner's purchase finds the open setup, reads X canceled, closes it with ONE alert, and proceeds", async () => {
			await useRealCloser();
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);
			authz.mockResolvedValue({ orgId: "org-1", userId: "user-2" } as never);
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			stripe.subscriptions.retrieve.mockResolvedValue(subX("canceled"));
			db.queue.push([openRow({ closed_at: new Date() })]);
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_new" });
			expect(db.sets).toEqual([expect.objectContaining({ closed_reason: "ended" })]);
			expect(emitAlertEvent).toHaveBeenCalledTimes(1);
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({
					resource_id: "sub_x",
					summary: expect.stringContaining("whose unfinished setup was closed because the subscription ended"),
				}),
			);
			expect(vi.mocked(emitAlertEvent).mock.calls[0]?.[2]?.summary).not.toMatch(/purchase flow cancelled or was replacing/);
		});

		it("an expired X whose payment never happened is closed with no alert", async () => {
			const closer = await realCloser();
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			db.queue.push([openRow({ closed_at: new Date() })]);
			await expect(closer(openRow(), { sub: subX("incomplete_expired") as never })).resolves.toBe("closed");
			expect(emitAlertEvent).not.toHaveBeenCalled();
			// #6052: the close ran in one transaction, after its three raw statements (the lock timeout, the
			// committed-hold probe, the SHARE lock on payment_holds); real Postgres pins what they do.
			expect(db.transaction).toHaveBeenCalledTimes(1);
			expect(db.execute).toHaveBeenCalledTimes(3);
		});

		it("two readers closing the same setup at once: one compare-and-set returns it, and only that caller alerts and logs", async () => {
			const closer = await realCloser();
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);
			db.queue.push([openRow({ closed_at: new Date() })]); // the first UPDATE … RETURNING wins
			db.queue.push([]); // the second matches nothing
			const x = subX("canceled") as never;
			await expect(Promise.all([closer(openRow(), { sub: x }), closer(openRow(), { sub: x })])).resolves.toEqual([
				"closed",
				"closed",
			]);
			expect(db.sets).toHaveLength(2);
			expect(emitAlertEvent).toHaveBeenCalledTimes(1);
			expect(events()).toEqual(["billing.pending_org_setup.closed"]);
		});

		it("fails closed: a Stripe read of X that fails refuses with the try-again clause, writes nothing and buys nothing", async () => {
			await useRealCloser();
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			stripe.subscriptions.retrieve.mockRejectedValue(Object.assign(new Error("Stripe 500"), { type: "StripeAPIError" }));
			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: TRY_AGAIN });
			await expect(createCheckoutSession("pro")).rejects.toThrow(TRY_AGAIN);
			// The payments read inside the closer fails too: the same.
			stripe.subscriptions.retrieve.mockResolvedValue(subX("incomplete_expired"));
			stripe.invoicePayments.list.mockRejectedValue(new Error("Stripe 503"));
			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: TRY_AGAIN });
			expect(db.update).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		});

		it("an org whose row is live gets 'change the plan instead', and the guard is not reached", async () => {
			orgBilling.mockResolvedValue(rowNames("sub_y", "active"));
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			await expect(createSubscriptionIntent("pro")).resolves.toEqual({
				error: "This organization already has an active subscription — change the plan instead.",
			});
			expect(openPendingOrgSetupsForOrg).not.toHaveBeenCalled();
		});
	});

	describe("C85 — a refused or ended setup never locks the org out", () => {
		it("after the setup is closed, the org's plan purchase is not refused", async () => {
			await useRealCloser();
			// What the guard reads once the setup is closed: the closed row (or none — the SQL skips it).
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([
				openRow({ closed_at: new Date(), closed_reason: "org_has_plan", refused_reason: "org_has_plan" }),
			]);
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_new" });
		});
	});

	// From S9 (#5937) the refusal beside a live Y no longer closes the setup: it opens a `needs_operator`
	// hold on X and leaves the setup open (I16). The full A cases are in billing-new-org-link.test.ts; these
	// pin the calls the link makes through this file's mocks.
	describe("C88 / C80 — the link refuses beside a live plan under a hold, before and after the sync", () => {
		const input = { orgId: "org-1", subscriptionId: "sub_1", customerId: "cus_1" };
		const payer = { capacity: "organization" as const, billingCountry: "de" };
		const x = { id: "sub_1", status: "active", customer: "cus_1", latest_invoice: "in_1", metadata: { created_by: "user-1" } };

		beforeEach(() => {
			stripe.customers.retrieve.mockResolvedValue({ deleted: false, metadata: { created_by: "user-1" } });
			vi.mocked(pendingOrgSetupFor).mockResolvedValue(setupRow({ created_org_id: "org-1" }));
		});

		it("the row names a live Y before the link: refused before any Stripe write — a needs_operator hold, the setup left open, alerted", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);
			stripe.subscriptions.retrieve.mockResolvedValue(x);
			orgBilling.mockResolvedValue(rowNames("sub_y", "active"));

			const r = await linkSubscriptionToNewOrg({ ...input, payer });

			expect(r).toEqual({
				kind: "refused",
				clause:
					"This organization already has an active plan, so this payment was not linked to it. Contact support at support@alethialabs.io, who will refund it or move it to the right organization. We have raised this with support.",
			});
			expect(stripe.customers.update).not.toHaveBeenCalled();
			expect(stripe.subscriptions.update).not.toHaveBeenCalled();
			expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
			expect(markPendingOrgSetupLinked).not.toHaveBeenCalled();
			expect(db.update).not.toHaveBeenCalled(); // no payer write
			expect(vi.mocked(openHold).mock.calls[0]?.[1]).toMatchObject({
				subscriptionId: "sub_1",
				payerKey: "user-1",
				invoiceId: "in_1",
				state: "needs_operator",
				openedBy: "link",
				openNote: "link_refused",
			});
			expect(recordSetupRefusal).toHaveBeenCalledWith({ userId: "user-1", subscriptionId: "sub_1", refused: "org_has_plan", close: false });
			expect(closePendingOrgSetup).not.toHaveBeenCalled();
			expect(events()).toEqual(["billing.new_org_link.refused"]);
			expect(emitAlertEvent).toHaveBeenCalledTimes(1);
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({
					resource_id: "sub_1",
					summary: expect.stringContaining("the link refused because the team already has another live plan"),
				}),
			);
		});

		it("a trialing Y refuses the same way; the clause claims no alert when none reached a channel", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(x);
			orgBilling.mockResolvedValue(rowNames("sub_y", "trialing"));
			const r = await linkSubscriptionToNewOrg(input);
			expect(r).toMatchObject({ kind: "refused" });
			expect("clause" in r && r.clause).not.toMatch(/raised/);
		});

		it("race: the row names nothing at the first read and Y after the sync — refused, X's metadata already written, still not marked", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(x);
			db.queue.push([{ name: "LinkedCo" }]);
			stripe.subscriptions.update.mockResolvedValue({ ...x, metadata: { created_by: "user-1", organization_id: "org-1" } });
			orgBilling.mockResolvedValueOnce(null).mockResolvedValueOnce(rowNames("sub_y", "active"));
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");

			const r = await linkSubscriptionToNewOrg({ ...input, payer });

			expect(r).toMatchObject({ kind: "refused", clause: expect.stringMatching(/already has an active plan/) });
			expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
			expect(markPendingOrgSetupLinked).not.toHaveBeenCalled();
			expect(db.update).not.toHaveBeenCalled();
			expect(openHold).toHaveBeenCalledTimes(1);
			expect(events()).toEqual(["billing.new_org_link.refused"]);
		});

		it("control (C76): an ignored sync whose row names X itself is linked, and reports X's state", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(x);
			db.queue.push([{ name: "LinkedCo" }]);
			stripe.subscriptions.update.mockResolvedValue({ ...x, metadata: { created_by: "user-1", organization_id: "org-1" } });
			orgBilling.mockResolvedValueOnce(null).mockResolvedValueOnce(rowNames("sub_1", "active"));
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");

			await expect(linkSubscriptionToNewOrg(input)).resolves.toEqual({ kind: "linked", planState: "active", paymentUrl: null });
			expect(markPendingOrgSetupLinked).toHaveBeenCalledWith("user-1", "sub_1", "org-1");
			expect(openHold).not.toHaveBeenCalled();
			expect(events()).toEqual([]);
		});

		it("the link runs the closer on its setup before it answers, telling it the link refuses beside a live plan itself", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(x);
			db.queue.push([{ name: "LinkedCo" }]);
			stripe.subscriptions.update.mockResolvedValue({ ...x, metadata: { created_by: "user-1", organization_id: "org-1" } });
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("applied");
			await linkSubscriptionToNewOrg(input);
			expect(settleOpenSetup).toHaveBeenCalledWith(expect.objectContaining({ subscription_id: "sub_1" }), {
				sub: x,
				orgId: "org-1",
				linkRefuses: true,
			});
		});

		it("the closer itself, told `linkRefuses`, writes nothing beside a live Y and answers open", async () => {
			const closer = await realCloser();
			orgBilling.mockResolvedValue(rowNames("sub_y", "active"));
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");
			const linkedX = subX("active", { created_by: "user-1", organization_id: "org-1" }) as never;
			await expect(closer(openRow(), { sub: linkedX, orgId: "org-1", linkRefuses: true })).resolves.toBe("open");
			expect(db.update).not.toHaveBeenCalled();
			expect(emitAlertEvent).not.toHaveBeenCalled();
		});
	});

	describe("C96 — an X already linked in Stripe, whose mark never landed, is adopted", () => {
		const linkedX = () => subX("active", { created_by: "user-1", organization_id: "org-1" });

		beforeEach(async () => {
			await useRealCloser();
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			stripe.checkout.sessions.create.mockResolvedValue({ url: "https://checkout.test/s" } as never);
		});

		// ADR 0004 D5 (O2, #6015): Checkout gained the row predicate, so the call that adopts X is then refused
		// by it — X is the org's live plan. The guard runs first, so the adoption is unchanged.
		it("the org's row names X: createCheckoutSession sets linked_at, then the row predicate refuses beside the live X", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(linkedX());
			orgBilling.mockResolvedValue(rowNames("sub_x", "active"));
			db.queue.push([openRow({ linked_at: new Date() })]);
			await expect(createCheckoutSession("pro")).rejects.toThrow(/change the plan instead/);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
			expect(db.sets).toEqual([expect.objectContaining({ linked_at: expect.any(Date) })]);
			expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
			expect(events()).toEqual(["billing.pending_org_setup.adopted"]);
		});

		it("a concurrent resume lookup sets nothing twice: only one compare-and-set returns the row", async () => {
			const closer = await realCloser();
			orgBilling.mockResolvedValue(rowNames("sub_x", "active"));
			db.queue.push([openRow({ linked_at: new Date() })]);
			db.queue.push([]);
			const x = linkedX() as never;
			await expect(Promise.all([closer(openRow(), { sub: x }), closer(openRow(), { sub: x })])).resolves.toEqual([
				"linked",
				"linked",
			]);
			expect(events()).toEqual(["billing.pending_org_setup.adopted"]);
		});

		it("the row does not name X yet: the closer syncs X once, then adopts", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(linkedX());
			orgBilling.mockResolvedValueOnce(null).mockResolvedValueOnce(rowNames("sub_x", "active")).mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("applied");
			db.queue.push([openRow({ linked_at: new Date() })]);
			await expect(createCheckoutSession("pro")).resolves.toEqual({ url: "https://checkout.test/s" });
			expect(syncSubscriptionToBilling).toHaveBeenCalledTimes(1);
			expect(syncSubscriptionToBilling).toHaveBeenCalledWith(linkedX(), { replaceCustomer: true });
			expect(db.sets).toEqual([expect.objectContaining({ linked_at: expect.any(Date) })]);
		});

		it("the row names another live Y: the S1 refusal — closed with org_has_plan, alerted", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);
			stripe.subscriptions.retrieve.mockResolvedValue(linkedX());
			orgBilling.mockResolvedValue(rowNames("sub_y", "active"));
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");
			db.queue.push([openRow({ closed_at: new Date() })]);
			// The setup is closed, then the row predicate refuses beside the live Y (ADR 0004 D5, O2).
			await expect(createCheckoutSession("pro")).rejects.toThrow(/change the plan instead/);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
			expect(db.sets).toEqual([
				expect.objectContaining({ closed_reason: "org_has_plan", refused_reason: "org_has_plan" }),
			]);
			expect(emitAlertEvent).toHaveBeenCalledTimes(1);
			expect(events()).toEqual(["billing.pending_org_setup.closed"]);
		});

		// C120 (amendment 2026-11-04, slice S12): the refusal above applies only to a LIVE X. An `incomplete`
		// X can still be paid, so the guard's closer writes nothing and raises nothing, and the setup stays
		// open. Guard order (§5.7): the org's row names a live Y, so Checkout still reads the live-plan copy,
		// not the open-setup copy. On dev at aed8b609b the closer closed the setup with org_has_plan and
		// alerted; at 9fb2f9920 it stayed open but Checkout answered with the open-setup copy.
		it("C120: X incomplete beside a live Y — the guard's closer writes nothing and raises nothing, and Checkout reads 'change the plan instead'", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);
			for (const yStatus of ["active", "trialing"]) {
				stripe.subscriptions.retrieve.mockResolvedValue(subX("incomplete", { created_by: "user-1", organization_id: "org-1" }));
				orgBilling.mockResolvedValue(rowNames("sub_y", yStatus));
				vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");
				await expect(createCheckoutSession("pro")).rejects.toThrow(
					/^This organization already has an active subscription — change the plan instead\.$/,
				);
			}
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
			expect(db.update).not.toHaveBeenCalled();
			expect(db.transaction).not.toHaveBeenCalled();
			expect(emitAlertEvent).not.toHaveBeenCalled();
			expect(events()).toEqual([]);
		});

		// One definition of "another live plan" (the link's `namesOtherLivePlan`, which counts past_due): beside
		// a past_due Y the incomplete X's setup stays open too, and Checkout reads the row predicate's own
		// unpaid-invoice copy for that row.
		it("C120 beside a past_due Y: nothing written or raised, and Checkout reads the row predicate's unpaid-invoice copy", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(subX("incomplete", { created_by: "user-1", organization_id: "org-1" }));
			orgBilling.mockResolvedValue(rowNames("sub_y", "past_due"));
			vi.mocked(syncSubscriptionToBilling).mockResolvedValue("ignored");
			await expect(createCheckoutSession("pro")).rejects.toThrow(/^This organization's plan has an unpaid invoice, so a second plan was not started\./);
			expect(db.update).not.toHaveBeenCalled();
			expect(emitAlertEvent).not.toHaveBeenCalled();
		});

		// The closer answers open for this X without reading the row (its metadata names no org yet), so the
		// throw comes from the guard's own row read. Before round 4 that read sat outside the guard's try, and
		// the raw database error escaped instead of the try-again clause.
		it("fails closed: with an incomplete X, the guard's own billing-row read that throws refuses with the try-again clause and buys nothing", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(subX("incomplete"));
			orgBilling.mockRejectedValue(new Error("db down"));
			await expect(createCheckoutSession("pro")).rejects.toThrow(TRY_AGAIN);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
			expect(db.update).not.toHaveBeenCalled();
		});

		it("control: metadata naming ANOTHER user is never adopted, and the guard refuses", async () => {
			stripe.subscriptions.retrieve.mockResolvedValue(subX("active", { created_by: "user-9", organization_id: "org-1" }));
			orgBilling.mockResolvedValue(rowNames("sub_x", "active"));
			await expect(createCheckoutSession("pro")).rejects.toThrow(CREATOR_REFUSAL);
			expect(db.update).not.toHaveBeenCalled();
			expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
		});
	});

	describe("C97 — an X Stripe cannot find is never closed automatically", () => {
		it("the guard refuses as for any open setup, and closes nothing", async () => {
			await useRealCloser();
			vi.mocked(openPendingOrgSetupsForOrg).mockResolvedValue([openRow()]);
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", status: "none" } as never);
			mintSucceeds();
			stripe.subscriptions.retrieve.mockRejectedValue(
				Object.assign(new Error("No such subscription"), { code: "resource_missing" }),
			);
			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: expect.stringMatching(CREATOR_REFUSAL) });
			expect(db.update).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});
	});
});

// ── ADR 0002 S2 (#5741): the user: purchase lease ───────────────────────────────────────────────────
//
// The create-a-team purchase and its link run under `user:<userId>` (a `purchase_leases` row) — from S3
// (#5754) alone, without S2's one-release `new-org:<userId>` advisory key. Every Stripe write renews the lease first (rule
// 1); the mint needs the renewal to leave more than its worst case (rule 2); the secret leaves only after
// a renewal made after the create returned (rule 3); a failed gate closes out what was minted — void
// first, cancel stamped `alethia:closeout` only after a proven void — and writes nothing else (rule 4).
// The lease itself, against real Postgres, is tests/integration/payment-hold-lease.test.ts.
describe("ADR 0002 S2 — the user: purchase lease (#5741)", () => {
	const PURCHASE_IN_PROGRESS =
		"Another purchase on this account is being started right now, so nothing new was started. Wait a moment and try again.";
	const PURCHASE_STOPPED =
		"This purchase took too long and was stopped, or another one on this account took over, so nothing new was started. Wait a moment and try again.";
	const minted = {
		id: "sub_z",
		latest_invoice: { id: "in_z", confirmation_secret: { client_secret: "cs_z" } },
	};
	const ownedCustomer = { id: "cus_own", deleted: false, metadata: { created_by: "user-1" } };

	/** The lease answers true until `subscriptions.create` has been called, then false (it was lost). */
	function loseLeaseAfterMint(): void {
		purchaseLease.renewLease.mockImplementation(async () => stripe.subscriptions.create.mock.calls.length === 0);
	}

	it("only the purchase client is bounded: the shared client keeps the SDK's defaults (meter, sync, reconcile)", async () => {
		const config = {
			appUrl: "https://app.test",
			secretKey: "sk_test_unit_never_used",
			webhookSecret: "whsec_unit_never_used",
			prices: { pro: "price_pro" },
		};
		// One read per client built.
		vi.mocked(getStripeConfig).mockReturnValueOnce(config).mockReturnValueOnce(config);
		const real = await vi.importActual<typeof import("@/lib/billing/stripe")>("@/lib/billing/stripe");
		const { default: Stripe } = await vi.importActual<typeof import("stripe")>("stripe");
		const sdkDefaults = new Stripe("sk_test_unit_never_used");

		const purchase = real.getPurchaseStripe();
		expect(purchase.getApiField("timeout")).toBe(20_000);
		expect(purchase.getMaxNetworkRetries()).toBe(1);

		// `lib/billing/meter.ts` reports through `getStripe()`: it must keep the SDK's 80s / 2 retries.
		const shared = real.getStripe();
		expect(shared).not.toBe(purchase);
		expect(shared.getApiField("timeout")).toBe(sdkDefaults.getApiField("timeout"));
		expect(shared.getMaxNetworkRetries()).toBe(sdkDefaults.getMaxNetworkRetries());
		expect(shared.getApiField("timeout")).toBe(80_000);
	});

	it("the create-a-team mint goes through the purchase client, and since ADR 0004 O4 so does the org-plan mint", async () => {
		// The purchase client is its own fake here, so the call is attributed to the client that made it.
		const purchaseClient = makeStripe();
		purchaseClient.customers.retrieve.mockResolvedValue(ownedCustomer);
		purchaseClient.subscriptions.create.mockResolvedValue(minted);
		purchaseClient.subscriptions.list.mockResolvedValue({ data: [] });
		vi.mocked(getPurchaseStripe).mockReturnValue(purchaseClient as never);
		await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });
		expect(purchaseClient.subscriptions.create).toHaveBeenCalledTimes(1);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();

		purchaseClient.subscriptions.create.mockClear();
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", plan: "community", status: "none" } as never);
		purchaseClient.subscriptions.create.mockResolvedValue({
			id: "sub_org",
			latest_invoice: { confirmation_secret: { client_secret: "cs_org" } },
		});
		await createSubscriptionIntent("pro");
		expect(purchaseClient.subscriptions.create).toHaveBeenCalledTimes(1);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("a subscription whose record could not be written is closed out (§5.2): void first, cancel stamped, nothing renewed after the gate", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		vi.mocked(recordPendingOrgSetup).mockRejectedValueOnce(new Error("db down"));

		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" }),
		).rejects.toThrow(/couldn't start the purchase/i);

		expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_z");
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", {
			cancellation_details: { comment: "alethia:closeout" },
		});
		expect(stripe.invoices.voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
			stripe.subscriptions.cancel.mock.invocationCallOrder[0],
		);
		// The close-out renews nothing: the only renewal after the create is the gate itself.
		const afterCreate = purchaseLease.renewLease.mock.invocationCallOrder.filter(
			(order) => order > stripe.subscriptions.create.mock.invocationCallOrder[0],
		);
		expect(afterCreate).toHaveLength(1);
	});

	it("rules 1 and 4: a lease lost before that cancel turns it into the close-out — void first, cancel stamped", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		vi.mocked(recordPendingOrgSetup).mockRejectedValueOnce(new Error("db down"));
		// Held through the gate (the first renewal after the create), lost at the cancel's fence.
		purchaseLease.renewLease.mockImplementation(async () => {
			const after = purchaseLease.renewLease.mock.invocationCallOrder.filter(
				(order) => stripe.subscriptions.create.mock.calls.length > 0 && order > stripe.subscriptions.create.mock.invocationCallOrder[0],
			);
			return after.length < 2;
		});

		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" }),
		).rejects.toThrow(/couldn't start the purchase/i);

		expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_z");
		expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", {
			cancellation_details: { comment: "alethia:closeout" },
		});
	});

	it("puts the billing address on the customer BEFORE the mint, and refuses with no address (ЗДДС чл. 114, ал. 1, т. 7)", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		const billingAddress = { name: "NewCo Ltd", line1: "1 Main St", city: "NYC", postalCode: "10001", country: "US" };

		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own", billingAddress }),
		).resolves.toMatchObject({ kind: "intent" });
		expect(requireCustomerBillingAddress).toHaveBeenCalledWith(
			expect.objectContaining({ customerId: "cus_own", billingAddress }),
		);
		expect(vi.mocked(requireCustomerBillingAddress).mock.invocationCallOrder.at(-1) ?? 0).toBeLessThan(
			stripe.subscriptions.create.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("refuses the create-a-team purchase when the address step refuses, and mints nothing", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		vi.mocked(requireCustomerBillingAddress).mockRejectedValueOnce(
			new PaidOrderRefusedError("Add a billing address before subscribing."),
		);
		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" }),
		).resolves.toEqual({ kind: "refused", message: "Add a billing address before subscribing." });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("takes the user: lease and NO advisory key — S3 dropped S2's one-release new-org: key", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);

		await expect(
			createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" }),
		).resolves.toMatchObject({ kind: "intent" });

		expect(withPurchaseLease).toHaveBeenCalledWith("user:user-1", expect.any(Function));
		expect(withPurchaseLock).not.toHaveBeenCalled();
	});

	it("mints with an idempotency key naming the holder, after a renewal that demands the mint's worst case", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(r).toMatchObject({ kind: "intent", clientSecret: "cs_z" });
		expect(stripe.subscriptions.create.mock.calls[0][1]).toEqual({ idempotencyKey: "mint-user:user-1-holder-1" });
		// Rule 2: 2 attempts x 20s + a 10s margin, asked of the renewal right before the create.
		const deadlineRenewal = purchaseLease.renewLease.mock.calls.findIndex(([, min]) => min === 50_000);
		expect(deadlineRenewal).toBeGreaterThanOrEqual(0);
		expect(purchaseLease.renewLease.mock.invocationCallOrder[deadlineRenewal]).toBeLessThan(
			stripe.subscriptions.create.mock.invocationCallOrder[0],
		);
		// Rule 3: one more renewal AFTER the create, before the secret is returned.
		const last = purchaseLease.renewLease.mock.invocationCallOrder.at(-1) ?? 0;
		expect(last).toBeGreaterThan(stripe.subscriptions.create.mock.invocationCallOrder[0]);
	});

	it("rule 2: a renewal that cannot leave the mint's worst case mints nothing and refuses", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		purchaseLease.renewLease.mockImplementation(async (_lease, min) => (min ?? 0) < 50_000);

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(r).toEqual({ kind: "refused", message: PURCHASE_STOPPED });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("rule 1: a lease lost before the sweep's cancel makes no Stripe write at all and refuses", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.list.mockResolvedValue({
			data: [{ id: "sub_dangling", status: "incomplete", latest_invoice: "in_dangling", metadata: {} }],
		});
		purchaseLease.renewLease.mockResolvedValue(false);

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(r).toEqual({ kind: "refused", message: PURCHASE_STOPPED });
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("rule 1: a lease lost before the customer create mints no customer", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		purchaseLease.renewLease.mockResolvedValue(false);

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" });

		expect(r).toEqual({ kind: "refused", message: PURCHASE_STOPPED });
		expect(stripe.customers.create).not.toHaveBeenCalled();
	});

	it("rules 3–4: a gate that fails returns no secret, records nothing, voids Z's invoice and cancels Z stamped alethia:closeout", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		loseLeaseAfterMint();

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(r).toEqual({ kind: "refused", message: PURCHASE_IN_PROGRESS });
		expect(JSON.stringify(r)).not.toContain("cs_z");
		expect(recordPendingOrgSetup).not.toHaveBeenCalled();
		expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_z");
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", {
			cancellation_details: { comment: "alethia:closeout" },
		});
		expect(stripe.invoices.voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
			stripe.subscriptions.cancel.mock.invocationCallOrder[0],
		);
		// The close-out renews nothing: the only renewal after the create is the gate itself.
		const afterCreate = purchaseLease.renewLease.mock.invocationCallOrder.filter(
			(order) => order > stripe.subscriptions.create.mock.invocationCallOrder[0],
		);
		expect(afterCreate).toHaveLength(1);
	});

	it("rule 4: a gate whose renewal THROWS is a failed gate — closed out, no secret", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		purchaseLease.renewLease.mockImplementation(async () => {
			if (stripe.subscriptions.create.mock.calls.length > 0) throw new Error("connection reset");
			return true;
		});

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(r).toEqual({ kind: "refused", message: PURCHASE_IN_PROGRESS });
		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", {
			cancellation_details: { comment: "alethia:closeout" },
		});
	});

	it("rule 4: the close-out NEVER cancels a subscription whose void is not proven (a paid invoice cannot be voided)", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		loseLeaseAfterMint();
		stripe.invoices.voidInvoice.mockRejectedValue(new Error("You can only pass in open invoices."));
		stripe.invoices.retrieve.mockResolvedValue({ status: "paid" });

		const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(r).toEqual({ kind: "refused", message: PURCHASE_IN_PROGRESS });
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		expect(recordPendingOrgSetup).not.toHaveBeenCalled();
	});

	it("rule 4: a void whose response was lost but which re-reads void is proven — then Z is cancelled", async () => {
		stripe.customers.retrieve.mockResolvedValue(ownedCustomer);
		stripe.subscriptions.create.mockResolvedValue(minted);
		loseLeaseAfterMint();
		stripe.invoices.voidInvoice.mockRejectedValue(new Error("socket hang up"));
		stripe.invoices.retrieve.mockResolvedValue({ status: "void" });

		await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

		expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", {
			cancellation_details: { comment: "alethia:closeout" },
		});
	});

	it("the org-plan purchase takes its advisory lock AND the org-plan: lease (ADR 0004 O4), never the user: one", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", plan: "community", status: "none" } as never);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_org",
			latest_invoice: { confirmation_secret: { client_secret: "cs_org" } },
		});

		await createSubscriptionIntent("pro");

		expect(withPurchaseLock).toHaveBeenCalledWith("org-plan:org-1", expect.any(Function));
		expect(withPurchaseLease).toHaveBeenCalledTimes(1);
		expect(withPurchaseLease).toHaveBeenCalledWith("org-plan:org-1", expect.any(Function));
		expect(purchaseLease.renewLease).toHaveBeenCalled();
	});

	describe("the link", () => {
		const input = { orgId: "org-1", subscriptionId: "sub_1", customerId: "cus_1" };

		/** X as Stripe returns it before the link, and the customer this user minted. */
		function unlinkedX(): void {
			stripe.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", customer: "cus_1", metadata: {} });
			stripe.customers.retrieve.mockResolvedValue({ deleted: false, metadata: { created_by: "user-1" } });
			db.queue.push([{ name: "LinkedCo" }]);
			stripe.subscriptions.update.mockResolvedValue({ id: "sub_1", metadata: { organization_id: "org-1" } });
		}

		it("runs under the user: lease alone (no advisory key, S3), renewing before each Stripe write", async () => {
			unlinkedX();

			await linkSubscriptionToNewOrg(input);

			expect(withPurchaseLease).toHaveBeenCalledWith("user:user-1", expect.any(Function));
			expect(withPurchaseLock).not.toHaveBeenCalled();
			const renewals = purchaseLease.renewLease.mock.invocationCallOrder;
			expect(renewals).toHaveLength(2);
			expect(renewals[0]).toBeLessThan(stripe.customers.update.mock.invocationCallOrder[0]);
			expect(renewals[1]).toBeGreaterThan(stripe.customers.update.mock.invocationCallOrder[0]);
			expect(renewals[1]).toBeLessThan(stripe.subscriptions.update.mock.invocationCallOrder[0]);
		});

		it("a lost lease stops it before the Stripe write and is THROWN (retryable), never a final refusal", async () => {
			unlinkedX();
			purchaseLease.renewLease.mockResolvedValue(false);

			await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(PURCHASE_STOPPED);
			expect(stripe.customers.update).not.toHaveBeenCalled();
			expect(stripe.subscriptions.update).not.toHaveBeenCalled();
			expect(markPendingOrgSetupLinked).not.toHaveBeenCalled();
		});

		it("a lease lost between the customer and the subscription write stops before the subscription write", async () => {
			unlinkedX();
			purchaseLease.renewLease.mockResolvedValueOnce(true).mockResolvedValue(false);

			await expect(linkSubscriptionToNewOrg(input)).rejects.toThrow(PURCHASE_STOPPED);
			expect(stripe.customers.update).toHaveBeenCalledTimes(1);
			expect(stripe.subscriptions.update).not.toHaveBeenCalled();
		});
	});
});

// ── ADR 0002 S3 (#5754): sweep classification, paging and customer reuse ────────────────────────────
//
// C18: the create-a-team sweep touches only the user's own create-a-team subscriptions (its OWN metadata
// has `created_by = U` and no `organization_id`); anything else on a swept customer is alerted on and left
// alone, and does not refuse. C20: the sweep's list is paged to the end, and refuses over 1000. C55: a
// customer naming an organization is never reused for create-a-team. The S2 hand-offs: a close-out that
// did not cancel raises an operator alert, and a mint answered with no invoice or no client secret is
// closed out before the error is thrown.
describe("ADR 0002 S3 (#5754)", () => {
	const TOO_MANY = /more unfinished checkouts than we can check automatically/;
	const mine = (id: string) => newOrgSub({ created_by: "user-1" }, "incomplete", id);
	const minted = {
		id: "sub_z",
		latest_invoice: { id: "in_z", confirmation_secret: { client_secret: "cs_z" } },
	};

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	/** The `subscriptions.list` page answering `customer` from `pages`, chosen by `starting_after`. */
	function pagedList(pages: Record<string, { data: unknown[]; has_more: boolean }>): void {
		stripe.subscriptions.list.mockImplementation(
			async ({ customer, starting_after }: { customer: string; starting_after?: string }) =>
				pages[`${customer}:${starting_after ?? ""}`] ?? { data: [], has_more: false },
		);
	}

	describe("C18 — another payer's subscription on a shared customer is left alone and alerted on", () => {
		it("cancels only U's own create-a-team subscription, alerts on the rest, and still mints", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			vi.mocked(emitAlertEvent).mockResolvedValue(1);
			// U's record names a customer an org now shares (a previous link rewrote it): swept, not reused.
			vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: ["cus_shared"] });
			stripe.customers.retrieve.mockResolvedValue({
				id: "cus_shared",
				deleted: false,
				metadata: { created_by: "user-1", organization_id: "org-9" },
			});
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			const orgPlan = newOrgSub({ organization_id: "org-9" }, "incomplete", "sub_orgplan");
			const ai = newOrgSub({ organization_id: "org-9", product_type: "ai_subscription" }, "incomplete", "sub_ai");
			const linkedByU = newOrgSub({ created_by: "user-1", organization_id: "org-9" }, "incomplete", "sub_linked");
			const otherUser = newOrgSub({ created_by: "user-2" }, "incomplete", "sub_other_user");
			pagedList({
				"cus_shared:": { data: [orgPlan, ai, mine("sub_mine"), linkedByU, otherUser], has_more: false },
			});
			stripe.subscriptions.create.mockResolvedValue(minted);

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" });

			expect(r).toMatchObject({ kind: "intent", customerId: "cus_new" });
			expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
			expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_mine", {
			cancellation_details: { comment: "alethia:checkout_closed:hold_sub_mine" },
		});
			expect(stripe.invoices.voidInvoice).toHaveBeenCalledTimes(1);
			expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_sub_mine");
			// Not even read: the first-payment read is only for the user's own.
			expect(stripe.invoicePayments.list).not.toHaveBeenCalledWith(expect.objectContaining({ invoice: "in_sub_orgplan" }));
			for (const foreign of ["sub_orgplan", "sub_ai", "sub_linked", "sub_other_user"]) {
				expect(emitAlertEvent).toHaveBeenCalledWith(
					"org-platform",
					"system.platform.payment_needs_support",
					expect.objectContaining({
						resource_type: "stripe_subscription",
						resource_id: foreign,
						summary: expect.stringContaining("It was not cancelled"),
					}),
				);
			}
			// Its own summary — never alertPaymentNeedsSupport's "cancelled or was replacing" (§4.2 (1)).
			for (const [, , ctx] of vi.mocked(emitAlertEvent).mock.calls) {
				expect(ctx.summary).not.toMatch(/cancelled or was replacing/);
			}
		});

		it("a foreign subscription whose payment is processing does not refuse U's purchase", async () => {
			vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: ["cus_shared"] });
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_shared", deleted: false, metadata: { created_by: "user-1" } });
			pagedList({ "cus_shared:": { data: [newOrgSub({ organization_id: "org-9" }, "incomplete", "sub_orgplan")], has_more: false } });
			stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));
			stripe.subscriptions.create.mockResolvedValue(minted);

			await expect(createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" })).resolves.toMatchObject({ kind: "intent" });
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		});
	});

	describe("C20 — the sweep pages to the end, and refuses over the cap", () => {
		it("reads page 2: a processing subscription there refuses the purchase", async () => {
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			pagedList({
				"cus_own:": { data: [mine("sub_p1")], has_more: true },
				"cus_own:sub_p1": { data: [mine("sub_p2")], has_more: false },
			});
			stripe.invoicePayments.list.mockImplementation(async (p: { invoice: string }) =>
				invoicePayments(p.invoice === "in_sub_p2" ? "processing" : "requires_payment_method"),
			);
			stripe.subscriptions.create.mockResolvedValue(minted);

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

			expect(r).toEqual({ kind: "refused", message: expect.stringMatching(/still being processed/) });
			expect(stripe.subscriptions.list).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_own", status: "incomplete", limit: 100, starting_after: "sub_p1" }),
			);
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		/** `pages` full pages of 100 of U's never-paid subscriptions; the last says `lastHasMore`. */
		function fullPages(pages: number, lastHasMore: boolean): void {
			const answers: Record<string, { data: unknown[]; has_more: boolean }> = {};
			let after = "";
			for (let p = 0; p < pages; p++) {
				const data = Array.from({ length: 100 }, (_, i) => mine(`sub_${p}_${i}`));
				answers[`cus_own:${after}`] = { data, has_more: p < pages - 1 || lastHasMore };
				after = `sub_${p}_99`;
			}
			pagedList(answers);
		}

		it("more than 1000 incomplete subscriptions refuses, alerts, and touches none of them", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			fullPages(10, true);
			stripe.subscriptions.create.mockResolvedValue(minted);

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

			expect(r).toEqual({ kind: "refused", message: expect.stringMatching(TOO_MANY) });
			expect(stripe.subscriptions.list).toHaveBeenCalledTimes(10);
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({ resource_type: "stripe_customer", resource_id: "cus_own" }),
			);
		});

		it("exactly 1000, with nothing after them, is read in full and swept — the cap is not hit", async () => {
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			fullPages(10, false);
			stripe.subscriptions.create.mockResolvedValue(minted);

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

			expect(r).toMatchObject({ kind: "intent" });
			expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1000);
		});

		it("the org-plan purchase's sweep pages too, and refuses over the cap", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_own", plan: "community", status: "none" } as never);
			fullPages(10, true);
			stripe.subscriptions.create.mockResolvedValue(minted);

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: expect.stringMatching(TOO_MANY) });
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("unfinished setups on more customers than the cap refuse before any Stripe call", async () => {
			vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "over_cap" });

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" });

			expect(r).toEqual({ kind: "refused", message: expect.stringMatching(TOO_MANY) });
			expect(stripe.subscriptions.list).not.toHaveBeenCalled();
			expect(stripe.customers.create).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});
	});

	describe("C55 — a customer that names an organization is never reused for create-a-team", () => {
		const orgCustomer = { id: "cus_org", deleted: false, metadata: { created_by: "user-1", organization_id: "org-9" } };

		it("from the browser: a fresh customer is minted instead", async () => {
			stripe.customers.retrieve.mockResolvedValue(orgCustomer);
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			stripe.subscriptions.create.mockResolvedValue(minted);

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_org" });

			expect(r).toMatchObject({ kind: "intent", customerId: "cus_new" });
			expect(stripe.subscriptions.create).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_new" }),
				expect.anything(),
			);
		});

		it("from a record: a fresh customer is minted instead", async () => {
			vi.mocked(unlinkedPendingOrgSetupCustomers).mockResolvedValue({ kind: "all", customers: ["cus_org"] });
			stripe.customers.retrieve.mockResolvedValue(orgCustomer);
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			stripe.subscriptions.create.mockResolvedValue(minted);

			const r = await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" });

			expect(r).toMatchObject({ kind: "intent", customerId: "cus_new" });
			expect(stripe.customers.create).toHaveBeenCalledTimes(1);
		});
	});

	it("a prior a link already gave an organization_id is not this purchase's: its invoice is not voided, nothing is cancelled", async () => {
		const linkedPrior = newOrgSub({ created_by: "user-1", organization_id: "org-9" }, "canceled", "sub_linked_prior");
		stripe.subscriptions.retrieve.mockResolvedValue(linkedPrior);
		stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
		stripe.subscriptions.create.mockResolvedValue(minted);

		await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own", priorSubscriptionId: "sub_linked_prior" });

		expect(stripe.invoices.voidInvoice).not.toHaveBeenCalledWith("in_sub_linked_prior");
		expect(stripe.subscriptions.cancel).not.toHaveBeenCalledWith("sub_linked_prior");
		expect(forgetPendingOrgSetup).not.toHaveBeenCalled();
	});

	describe("the S2 hand-offs", () => {
		/** The lease holds through the mint, and is found lost at the artifact gate. */
		function loseLeaseAfterMint(): void {
			purchaseLease.renewLease.mockImplementation(async () => stripe.subscriptions.create.mock.calls.length === 0);
		}

		it("a close-out that could not cancel, on a customer this request created, alerts that no sweep can find it", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
			stripe.customers.create.mockResolvedValue({ id: "cus_new" });
			stripe.subscriptions.create.mockResolvedValue(minted);
			loseLeaseAfterMint();
			stripe.invoices.voidInvoice.mockRejectedValue(new Error("Stripe is unavailable"));
			stripe.invoices.retrieve.mockResolvedValue({ status: "open" });

			await expect(createNewOrgSubscriptionIntent("pro", { orgName: "NewCo" })).resolves.toMatchObject({ kind: "refused" });

			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({
					resource_id: "sub_z",
					summary: expect.stringMatching(/customer cus_new.*no purchase sweep will find it/),
				}),
			);
		});

		it("a close-out that could not cancel, on a reused customer, alerts that the next purchase sweeps it", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			stripe.subscriptions.create.mockResolvedValue(minted);
			loseLeaseAfterMint();
			stripe.invoices.voidInvoice.mockResolvedValue({ status: "void" });
			stripe.subscriptions.cancel.mockRejectedValue(new Error("Stripe is unavailable"));

			await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({ resource_id: "sub_z", summary: expect.stringMatching(/next purchase sweeps it only while/) }),
			);
		});

		it("a close-out that cancelled raises no alert", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			stripe.subscriptions.create.mockResolvedValue(minted);
			loseLeaseAfterMint();

			await createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" });

			expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", { cancellation_details: { comment: "alethia:closeout" } });
			expect(emitAlertEvent).not.toHaveBeenCalled();
		});

		it("a mint answered with no client secret is closed out — void first, cancel stamped — before the error", async () => {
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			stripe.subscriptions.create.mockResolvedValue({ id: "sub_z", latest_invoice: { id: "in_z", confirmation_secret: null } });

			await expect(
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" }),
			).rejects.toThrow(/client secret/);

			expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_z");
			expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_z", { cancellation_details: { comment: "alethia:closeout" } });
			expect(recordPendingOrgSetup).not.toHaveBeenCalled();
		});

		it("a mint answered with no invoice is closed out too: nothing is voidable, so it is not cancelled, and it is alerted on", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			stripe.customers.retrieve.mockResolvedValue({ id: "cus_own", deleted: false, metadata: { created_by: "user-1" } });
			stripe.subscriptions.create.mockResolvedValue({ id: "sub_z", latest_invoice: null });

			await expect(
				createNewOrgSubscriptionIntent("pro", { orgName: "NewCo", customerId: "cus_own" }),
			).rejects.toThrow(/did not return an invoice/);

			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({ resource_id: "sub_z" }),
			);
		});
	});
});

// ADR 0004's copy, written out here from the ADR rather than read from billing.ts, so a wording drift fails.
/** D7: a `past_due` (or `unpaid`) plan. */
const UNPAID_PLAN_COPY =
	"This organization's plan has an unpaid invoice, so a second plan was not started. Update the payment method in Billing, or contact support at support@alethialabs.io.";
/** D5 / D8: a live off-Stripe grant. */
const CONTRACT_PLAN_COPY =
	"This organization's plan is managed under a contract, so a plan cannot be bought here. Contact support at support@alethialabs.io.";
/** D2 (c): a `paused` subscription on the org's customer refuses with the contact-support copy. */
const PAUSED_PLAN_COPY =
	"A subscription on this organization's billing account is paused, so a second plan was not started. Contact support at support@alethialabs.io.";

// ── F3 (ADR 0002 §10.2, #5977) ───────────────────────────────────────────────
// The org-plan purchase minted a second plan beside a live subscription its webhook had not written
// yet: both flows trusted the row alone, and the sweep lists `incomplete` only. Both now list every
// subscription on the org's customer, paged to the end, and refuse beside a live org-plan one.
describe("F3 — the org-plan purchase lists the customer's live subscriptions before minting (#5977)", () => {
	/** A subscription as `subscriptions.list` returns it: one licensed line on `priceId`. */
	function listedSub(id: string, status: string, priceId = "price_pro", metadata: Record<string, string> = { organization_id: "org-1" }) {
		return {
			id,
			status,
			metadata,
			items: { data: [{ price: { id: priceId, recurring: { usage_type: "licensed" } } }] },
		};
	}

	/**
	 * Stripe's `subscriptions.list` over `subs`: filtered by `status` (`all` lists every one), paged by
	 * `starting_after`, `pageSize` to a page, with `has_more` set while more remain.
	 */
	function stripeLists(subs: ReturnType<typeof listedSub>[], pageSize = 100) {
		stripe.subscriptions.list.mockImplementation(async (params: { status?: string; starting_after?: string }) => {
			const matching = params.status === "all" ? subs : subs.filter((s) => s.status === params.status);
			const from = params.starting_after ? matching.findIndex((s) => s.id === params.starting_after) + 1 : 0;
			return { data: matching.slice(from, from + pageSize), has_more: from + pageSize < matching.length };
		});
	}

	/** The two org-plan purchase flows, each run to what it told the customer and whether it minted. */
	const flows = {
		createSubscriptionIntent: {
			run: async (): Promise<string | null> => {
				const r = await createSubscriptionIntent("pro");
				return "error" in r ? r.error : null;
			},
			minted: () => stripe.subscriptions.create.mock.calls.length,
		},
		createCheckoutSession: {
			run: async (): Promise<string | null> => {
				try {
					await createCheckoutSession("pro");
					return null;
				} catch (e) {
					return e instanceof Error ? e.message : String(e);
				}
			},
			minted: () => stripe.checkout.sessions.create.mock.calls.length,
		},
	};

	beforeEach(() => {
		// The row still reads `none`: the live subscription's webhook has not been written yet.
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: null, status: "none" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_new",
			latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
		});
		stripe.checkout.sessions.create.mockResolvedValue({ url: "https://checkout.test/sess" });
	});

	describe.each(Object.entries(flows))("%s", (_name, flow) => {
		it("refuses with \"change the plan instead\" when Stripe lists an ACTIVE org-plan subscription the row does not show yet", async () => {
			stripeLists([listedSub("sub_live", "active")]);

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/change the plan instead/));
			expect(flow.minted()).toBe(0);
			expect(stripe.subscriptions.list).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_1", status: "all" }),
			);
		});

		it.each(["trialing"])("refuses beside a %s org-plan subscription", async (status) => {
			stripeLists([listedSub("sub_live", status)]);

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/change the plan instead/));
			expect(flow.minted()).toBe(0);
		});

		// ADR 0004 C27 (the F3 half) and C19: `past_due` now refuses with D7's copy, and the live set gains
		// `unpaid` (D7's copy) and `paused` (the contact-support copy).
		it.each(["past_due", "unpaid"])("refuses beside a %s org-plan subscription with D7's copy: update the payment method", async (status) => {
			stripeLists([listedSub("sub_live", status)]);

			const refusal = await flow.run();
			expect(refusal).toBe(UNPAID_PLAN_COPY);
			expect(refusal).not.toMatch(/change the plan instead/);
			expect(flow.minted()).toBe(0);
		});

		it("refuses beside a paused org-plan subscription with the contact-support copy (ADR 0004 C19)", async () => {
			stripeLists([listedSub("sub_live", "paused")]);

			const refusal = await flow.run();
			expect(refusal).toBe(PAUSED_PLAN_COPY);
			expect(refusal).not.toMatch(/change the plan instead|payment method/);
			expect(flow.minted()).toBe(0);
		});

		it("an active one beside a past_due one still reads \"change the plan instead\"", async () => {
			stripeLists([listedSub("sub_dunning", "past_due"), listedSub("sub_live", "active")]);

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/change the plan instead/));
			expect(flow.minted()).toBe(0);
		});

		it("a paused AI subscription is not a plan, and does not refuse", async () => {
			stripeLists([
				listedSub("sub_ai", "paused", "price_ai_plus", { organization_id: "org-1", product_type: "ai_subscription" }),
			]);

			await expect(flow.run()).resolves.toBeNull();
			expect(flow.minted()).toBe(1);
		});

		it.each(["canceled", "incomplete_expired"])("a %s org-plan subscription does not refuse: the purchase goes ahead", async (status) => {
			stripeLists([listedSub("sub_ended", status)]);

			await expect(flow.run()).resolves.toBeNull();
			expect(flow.minted()).toBe(1);
		});

		it("an ACTIVE AI subscription on the same customer is not a plan, and does not refuse", async () => {
			stripeLists([
				listedSub("sub_ai", "active", "price_ai_plus", { organization_id: "org-1", product_type: "ai_subscription" }),
			]);

			await expect(flow.run()).resolves.toBeNull();
			expect(flow.minted()).toBe(1);
		});

		it("pages to the end: a live plan on the SECOND page (has_more) refuses", async () => {
			stripeLists([listedSub("sub_old", "canceled"), listedSub("sub_live", "active")], 1);

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/change the plan instead/));
			expect(flow.minted()).toBe(0);
			expect(stripe.subscriptions.list).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_1", status: "all", starting_after: "sub_old" }),
			);
		});

		it("more subscriptions than the cap: refuses, mints nothing, and alerts the operator with the fix", async () => {
			vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "org-platform");
			stripeLists(Array.from({ length: 1001 }, (_, i) => listedSub(`sub_${i}`, "canceled")));

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/more subscriptions than we can check automatically/));
			expect(flow.minted()).toBe(0);
			expect(emitAlertEvent).toHaveBeenCalledWith(
				"org-platform",
				"system.platform.payment_needs_support",
				expect.objectContaining({
					resource_type: "stripe_customer",
					resource_id: "cus_1",
					summary: expect.stringMatching(/Canceled subscriptions count toward the cap.*new Stripe customer/),
				}),
			);
			vi.unstubAllEnvs();
		});

		it("a live subscription with no licensed line (nothing to place it by) counts as a plan, and refuses", async () => {
			stripeLists([
				{
					id: "sub_metered_only",
					status: "active",
					metadata: { organization_id: "org-1" },
					items: { data: [{ price: { id: "price_meter", recurring: { usage_type: "metered" } } }] },
				},
			]);

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/change the plan instead/));
			expect(flow.minted()).toBe(0);
		});

		it("a list that fails mints nothing", async () => {
			stripe.subscriptions.list.mockRejectedValue(new Error("Stripe is unavailable"));

			// The embedded flow throws it; Checkout's `run` already reads a throw as its message.
			const outcome = await flow.run().catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
			expect(outcome).toEqual(expect.stringMatching(/Stripe is unavailable/));
			expect(flow.minted()).toBe(0);
		});
	});

	describe("createSubscriptionIntent: the live check runs after the sweep, and its failure is never swallowed", () => {
		// The sweep's list shows nothing; by the next list a subscription has turned up `active` — a hosted
		// Checkout the customer paid at Stripe meanwhile (paying takes no lock). Only a live check AFTER the
		// sweep reads it.
		it("a subscription that turns up active between the sweep and the mint refuses", async () => {
			let lists = 0;
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => {
				lists += 1;
				const subs = lists === 1 ? [] : [listedSub("sub_racing", "active")];
				return { data: params.status === "all" ? subs : subs.filter((s) => s.status === params.status), has_more: false };
			});

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({
				error: expect.stringMatching(/change the plan instead/),
			});
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(stripe.subscriptions.list.mock.calls.map(([p]) => p.status)).toEqual(["incomplete", "all"]);
		});

		it("the sweep's list succeeds and the live check's list throws: the error reaches the caller, nothing is minted", async () => {
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => {
				if (params.status === "all") throw new Error("Stripe is unavailable");
				return { data: [], has_more: false };
			});

			await expect(createSubscriptionIntent("pro")).rejects.toThrow(/Stripe is unavailable/);
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});
	});
});

describe("F2 — the AI subscription and hosted Checkout take their purchase locks; the org-plan sweep never touches an AI subscription (#6008)", () => {
	/** An `incomplete` subscription as `subscriptions.list` returns it: one licensed line on `priceId`. */
	function incompleteSub(id: string, priceId: string, metadata: Record<string, string>) {
		return {
			id,
			status: "incomplete",
			metadata,
			latest_invoice: `in_${id}`,
			items: { data: [{ price: { id: priceId, recurring: { usage_type: "licensed" } } }] },
		};
	}
	const AI_CHECKOUT = incompleteSub("sub_ai", "price_ai_plus", { organization_id: "org-1", product_type: "ai_subscription" });
	const PLAN_CHECKOUT = incompleteSub("sub_plan", "price_pro", { organization_id: "org-1" });

	/** A promise and the function that resolves it, so a test can hold a Stripe call open. */
	function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
		let resolve: (v: T) => void = () => undefined;
		const promise = new Promise<T>((r) => {
			resolve = r;
		});
		return { promise, resolve };
	}

	/** Lets every queued promise continuation run, so a request that is not blocked gets as far as it can. */
	async function settle(): Promise<void> {
		for (let i = 0; i < 100; i++) await Promise.resolve();
	}

	beforeEach(() => {
		// Back to the in-memory mutex: a busy answer queued by a test that failed before the action took the
		// lock would otherwise be handed to the next test's first lock (`clearAllMocks` keeps a queued once).
		vi.mocked(withPurchaseLock).mockReset();
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: null, status: "none" } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_new",
			latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
		});
		stripe.checkout.sessions.create.mockResolvedValue({ url: "https://checkout.test/sess" });
	});

	describe("the org-plan sweep", () => {
		it("leaves a never-paid `incomplete` AI subscription alone: not voided, not cancelled, and the plan is minted", async () => {
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => ({
				data: params.status === "incomplete" ? [AI_CHECKOUT] : [],
				has_more: false,
			}));

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_new" });
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
			// Not even read: its payment is not this sweep's question.
			expect(stripe.invoicePayments.list).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(1);
		});

		it("an AI subscription whose first payment is `processing` is not kept, and does not refuse the plan", async () => {
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => ({
				data: params.status === "incomplete" ? [AI_CHECKOUT] : [],
				has_more: false,
			}));
			stripe.invoicePayments.list.mockResolvedValue(invoicePayments("processing"));

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_new" });
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
		});

		it("still closes the org-plan one beside it: only the plan's invoice is voided, only the plan is cancelled", async () => {
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => ({
				data: params.status === "incomplete" ? [AI_CHECKOUT, PLAN_CHECKOUT] : [],
				has_more: false,
			}));

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_new" });
			expect(stripe.subscriptions.cancel.mock.calls.map(([id]) => id)).toEqual(["sub_plan"]);
			expect(stripe.invoices.voidInvoice.mock.calls.map(([id]) => id)).toEqual(["in_sub_plan"]);
		});
	});

	describe("createCheckoutSession takes `org-plan:<org>`, the key createSubscriptionIntent takes", () => {
		it("runs under that key", async () => {
			await createCheckoutSession("pro");

			expect(withPurchaseLock).toHaveBeenCalledWith("org-plan:org-1", expect.any(Function));
		});

		/**
		 * An intent whose mint is held open, and a Checkout started in a second tab while it is. Stripe lists
		 * nothing until the mint lands, then the intent's subscription in `status`. Answers both promises
		 * and the function that lands the mint.
		 */
		async function intentThenCheckout(status: string) {
			const mint = deferred<unknown>();
			stripe.subscriptions.create.mockReturnValue(mint.promise);
			const minted: ReturnType<typeof incompleteSub>[] = [];
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => ({
				data: minted.filter((s) => params.status === "all" || s.status === params.status),
				has_more: false,
			}));

			const intent = createSubscriptionIntent("pro");
			await settle();
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(1);
			const checkout = createCheckoutSession("pro");
			await settle();
			// The intent holds `org-plan:<org>`, so the Checkout has not started its Stripe reads.
			expect(stripe.subscriptions.list.mock.calls.map(([p]) => p.status)).toEqual(["incomplete", "all"]);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();

			const land = () => {
				minted.push({ ...incompleteSub("sub_new", "price_pro", { organization_id: "org-1" }), status });
				mint.resolve({ id: "sub_new", latest_invoice: { confirmation_secret: { client_secret: "cs_new" } } });
			};
			return { intent, checkout, land };
		}

		// What the lock buys is the ORDER: the Checkout's reads start only after the intent's mint. It does
		// NOT stop the double plan. The intent's subscription is `incomplete` until paid, the live check counts
		// only live statuses (`active`, `trialing`, `past_due`, `unpaid`, `paused`), never `incomplete`, and Checkout has no sweep, so the Checkout creates its
		// session beside the intent's payable one. That is ADR 0004 C21, owned by O6 (Checkout gains the
		// sweep); this test pins today's behaviour and must flip there.
		it("an intent and a Checkout in two tabs run one after the other; the Checkout still opens beside the intent's `incomplete` mint (ADR 0004 C21, open until O6)", async () => {
			const { intent, checkout, land } = await intentThenCheckout("incomplete");

			land();

			await expect(intent).resolves.toMatchObject({ subscriptionId: "sub_new" });
			await expect(checkout).resolves.toEqual({ url: "https://checkout.test/sess" });
			// The Checkout's live check ran after the intent's mint returned.
			const allList = stripe.subscriptions.list.mock.calls.findLastIndex(([p]) => p.status === "all");
			expect(stripe.subscriptions.list.mock.invocationCallOrder[allList]).toBeGreaterThan(
				stripe.subscriptions.create.mock.invocationCallOrder[0],
			);
		});

		it("an intent PAID before it releases the lock: the Checkout's live check reads it `active`, and refuses", async () => {
			const { intent, checkout, land } = await intentThenCheckout("active");

			land();

			await expect(intent).resolves.toMatchObject({ subscriptionId: "sub_new" });
			await expect(checkout).rejects.toThrow(/change the plan instead/);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		});

		it("busy past the wait: refuses with the in-progress copy, and creates no customer and no session", async () => {
			orgBilling.mockResolvedValue(null);
			vi.mocked(withPurchaseLock).mockResolvedValueOnce({ acquired: false });

			await expect(createCheckoutSession("pro")).rejects.toThrow(/Another purchase on this account is being started right now/);
			expect(stripe.customers.create).not.toHaveBeenCalled();
			expect(stripe.subscriptions.list).not.toHaveBeenCalled();
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		});
	});

	describe("createAiSubscriptionIntent takes its own `ai:<org>` key", () => {
		it("runs under `ai:<org>`, never under `org-plan:<org>`", async () => {
			await createAiSubscriptionIntent("ai_plus");

			expect(withPurchaseLock).toHaveBeenCalledTimes(1);
			expect(withPurchaseLock).toHaveBeenCalledWith("ai:org-1", expect.any(Function));
		});

		it("busy past the wait: refuses with the in-progress copy, and creates no customer and no subscription", async () => {
			orgBilling.mockResolvedValue(null);
			vi.mocked(withPurchaseLock).mockResolvedValueOnce({ acquired: false });

			await expect(createAiSubscriptionIntent("ai_plus")).rejects.toThrow(/Another purchase on this account is being started right now/);
			expect(stripe.customers.create).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("two AI purchases in two tabs run one after the other, and each still mints (this flow has no sweep or live check)", async () => {
			const first = deferred<unknown>();
			stripe.subscriptions.create
				.mockReturnValueOnce(first.promise)
				.mockResolvedValueOnce({ id: "sub_ai_2", latest_invoice: { confirmation_secret: { client_secret: "cs_2" } } });

			const a = createAiSubscriptionIntent("ai_plus");
			const b = createAiSubscriptionIntent("ai_plus");
			await settle();
			// The first holds the key across its mint, so the second has not reached Stripe.
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(1);

			first.resolve({ id: "sub_ai_1", latest_invoice: { confirmation_secret: { client_secret: "cs_1" } } });
			await expect(a).resolves.toMatchObject({ subscriptionId: "sub_ai_1" });
			await expect(b).resolves.toMatchObject({ subscriptionId: "sub_ai_2" });
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(2);
		});

		it("does not wait on an org-plan purchase of the same org: the two keys are separate", async () => {
			const planMint = deferred<unknown>();
			stripe.subscriptions.create.mockReturnValueOnce(planMint.promise).mockResolvedValueOnce({
				id: "sub_ai",
				latest_invoice: { confirmation_secret: { client_secret: "cs_ai" } },
			});

			const plan = createSubscriptionIntent("pro");
			await settle();
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(1);
			await expect(createAiSubscriptionIntent("ai_plus")).resolves.toMatchObject({ subscriptionId: "sub_ai" });

			planMint.resolve({ id: "sub_plan", latest_invoice: { confirmation_secret: { client_secret: "cs_plan" } } });
			await expect(plan).resolves.toMatchObject({ subscriptionId: "sub_plan" });
		});
	});
});

// ── O2 (ADR 0004 D5, D7, #6015) ──────────────────────────────────────────────
// One row predicate, `orgRowBlocksNewPlan`, in all three org-plan flows, read before any Stripe call: a row
// naming an `active`/`trialing` subscription, a row naming a `past_due` one (D7), and a subscription-less
// row that is a live, unexpired off-Stripe grant (D5). A lapsed grant does not refuse, and a subscription-
// less row is judged by D5 alone, whatever its status (B2).
describe("O2 — the row predicates refuse before any Stripe call (ADR 0004 D5, D7, #6015)", () => {
	const FUTURE = new Date("2099-01-01T00:00:00Z");
	const PAST = new Date("2020-01-01T00:00:00Z");

	/** Every Stripe call in the namespaces a purchase could touch: customers, subscriptions, Checkout. */
	function stripeCalls(): number {
		const groups = [stripe.customers, stripe.subscriptions, stripe.checkout.sessions];
		return groups.flatMap((g) => Object.values(g)).reduce((n, fn) => n + fn.mock.calls.length, 0);
	}

	/** The three org-plan flows, each run to what it told the customer (null when it went ahead). */
	const flows = {
		createSubscriptionIntent: {
			prepare: () => undefined,
			run: async (): Promise<string | null> => {
				const r = await createSubscriptionIntent("pro");
				return "error" in r ? r.error : null;
			},
			minted: () => stripe.subscriptions.create.mock.calls.length,
		},
		createCheckoutSession: {
			prepare: () => undefined,
			run: async (): Promise<string | null> => {
				try {
					await createCheckoutSession("pro");
					return null;
				} catch (e) {
					return e instanceof Error ? e.message : String(e);
				}
			},
			minted: () => stripe.checkout.sessions.create.mock.calls.length,
		},
		startProTrial: {
			prepare: () => {
				db.queue.push([{ proTrialConsumedAt: null }]); // the account's trial flag is unset
				// accountHasLiveSubscription: the actor owns no live org — a billing manager who is not an
				// owner (an owner of a live org is the separate case at the end of this block).
				db.queue.push([]);
				db.queue.push([]); // the trial flag's stamp
			},
			run: async (): Promise<string | null> => {
				try {
					await startProTrial();
					return null;
				} catch (e) {
					return e instanceof Error ? e.message : String(e);
				}
			},
			minted: () => stripe.subscriptions.create.mock.calls.length,
		},
	};

	beforeEach(() => {
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_new",
			latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
		});
		stripe.checkout.sessions.create.mockResolvedValue({ url: "https://checkout.test/sess" });
	});

	describe.each(Object.entries(flows))("%s", (_name, flow) => {
		it.each(["active", "trialing"])("a row naming a %s subscription refuses with \"change the plan instead\", before any Stripe call", async (status) => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_y", status, currentPeriodEnd: FUTURE } as never);
			flow.prepare();

			await expect(flow.run()).resolves.toEqual(expect.stringMatching(/already has an active subscription — change the plan instead/));
			expect(stripeCalls()).toBe(0);
		});

		// C27 (the intent), C28 (Checkout and the trial).
		it("C27/C28: a row naming a past_due subscription refuses with D7's copy, before any Stripe call", async () => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_y", status: "past_due", currentPeriodEnd: FUTURE } as never);
			flow.prepare();

			await expect(flow.run()).resolves.toBe(UNPAID_PLAN_COPY);
			expect(stripeCalls()).toBe(0);
		});

		// C29: K2 sequence 2. An `active` and a `trialing` grant, and one with no term end (never lapses).
		it.each([
			{ status: "active", end: FUTURE, term: "a term ending in 2099" },
			{ status: "trialing", end: FUTURE, term: "a term ending in 2099" },
			{ status: "active", end: null, term: "no term end" },
		])("C29: a live off-Stripe grant ($status, $term) refuses with the contract copy, and nothing is minted", async ({ status, end }) => {
			orgBilling.mockResolvedValue({ plan: "enterprise", stripeCustomerId: "cus_1", stripeSubscriptionId: null, status, currentPeriodEnd: end } as never);
			flow.prepare();

			await expect(flow.run()).resolves.toBe(CONTRACT_PLAN_COPY);
			expect(stripeCalls()).toBe(0);
			expect(flow.minted()).toBe(0);
		});

		// C45: B2. A subscription-less `past_due` row is a grant: D5 judges it, and D7's copy would be false.
		it("C45: an unexpired past_due grant gets the contract copy, never \"update the payment method\"", async () => {
			orgBilling.mockResolvedValue({ plan: "enterprise", stripeCustomerId: "cus_1", stripeSubscriptionId: null, status: "past_due", currentPeriodEnd: FUTURE } as never);
			flow.prepare();

			const refusal = await flow.run();
			expect(refusal).toBe(CONTRACT_PLAN_COPY);
			expect(refusal).not.toMatch(/payment method|unpaid invoice/);
			expect(stripeCalls()).toBe(0);
		});

		// C30. The `active` half is a pin (dev refuses no grant). The `past_due` half fails once D7's arm
		// is built without its subscription-id condition.
		it.each(["active", "past_due"])("C30: a LAPSED %s grant does not refuse, and the purchase goes ahead", async (status) => {
			orgBilling.mockResolvedValue({ plan: "enterprise", stripeCustomerId: "cus_1", stripeSubscriptionId: null, status, currentPeriodEnd: PAST } as never);
			flow.prepare();

			await expect(flow.run()).resolves.toBeNull();
			expect(flow.minted()).toBe(1);
		});

		it.each(["none", "canceled"])("a row naming a %s subscription does not refuse", async (status) => {
			orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_old", status, currentPeriodEnd: PAST } as never);
			flow.prepare();

			await expect(flow.run()).resolves.toBeNull();
			expect(flow.minted()).toBe(1);
		});

		it("a row that cannot be read fails the purchase before any Stripe call", async () => {
			orgBilling.mockRejectedValue(new Error("database unavailable"));
			flow.prepare();

			await expect(flow.run().catch((e: unknown) => (e instanceof Error ? e.message : String(e)))).resolves.toMatch(/database unavailable/);
			expect(stripeCalls()).toBe(0);
		});
	});

	// C29 for the trial, as production reaches it: the actor OWNS the grant org, so
	// `accountHasLiveSubscription`'s join returns that org's own `active`/`trialing` row. The contract copy
	// must win over "already used its free Pro trial", which is false for a grant org that never trialled.
	it.each(["active", "trialing"])("C29: the OWNER of a live %s grant org is told the contract copy by startProTrial, not the trial copy", async (status) => {
		orgBilling.mockResolvedValue({ plan: "enterprise", stripeCustomerId: "cus_1", stripeSubscriptionId: null, status, currentPeriodEnd: FUTURE } as never);
		db.queue.push([{ proTrialConsumedAt: null }]); // the account's trial flag is unset
		db.queue.push([{ status }]); // accountHasLiveSubscription: the grant org itself, which the actor owns

		await expect(startProTrial()).rejects.toThrow(CONTRACT_PLAN_COPY);
		expect(stripeCalls()).toBe(0);
	});

	it("the trial flag still refuses first: an account that used its trial is told so, even on a grant org", async () => {
		orgBilling.mockResolvedValue({ plan: "enterprise", stripeCustomerId: "cus_1", stripeSubscriptionId: null, status: "active", currentPeriodEnd: FUTURE } as never);
		db.queue.push([{ proTrialConsumedAt: new Date("2026-01-01") }]);

		await expect(startProTrial()).rejects.toThrow(/already used its free Pro trial/);
		expect(stripeCalls()).toBe(0);
	});

	it("an owner of ANOTHER live org whose own row is not a grant still gets the trial copy (unchanged)", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: null, status: "none", currentPeriodEnd: null } as never);
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([{ status: "active" }]); // another org the actor owns is live

		await expect(startProTrial()).rejects.toThrow(/already used its free Pro trial/);
		expect(stripeCalls()).toBe(0);
	});

	it("an owner of a live-subscription org still gets the trial copy first (unchanged)", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_y", status: "active", currentPeriodEnd: FUTURE } as never);
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([{ status: "active" }]); // that org's own row, which the actor owns

		await expect(startProTrial()).rejects.toThrow(/already used its free Pro trial/);
		expect(stripeCalls()).toBe(0);
	});

	it("Checkout reads the row BEFORE it takes the org-plan lock, so a refused row never queues on it", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_y", status: "past_due", currentPeriodEnd: FUTURE } as never);

		await expect(createCheckoutSession("pro")).rejects.toThrow(UNPAID_PLAN_COPY);
		expect(withPurchaseLock).not.toHaveBeenCalled();
	});
});

describe("O4 — the org-plan: lease inside the advisory key (ADR 0004 D3, #6037)", () => {
	const PURCHASE_IN_PROGRESS =
		"Another purchase on this account is being started right now, so nothing new was started. Wait a moment and try again.";
	const PURCHASE_STOPPED =
		"This purchase took too long and was stopped, or another one on this account took over, so nothing new was started. Wait a moment and try again.";
	/** `mintDeadlineMs()` from the purchase client's real constants: (1 + 1 retry) × 20s + 10s. */
	const MINT_DEADLINE_MS = 50_000;
	const minted = {
		id: "sub_org",
		latest_invoice: { id: "in_org", confirmation_secret: { client_secret: "cs_org" } },
	};

	/** A promise and the function that resolves it, so a test can hold a lease or a call open. */
	function deferred(): { promise: Promise<void>; resolve: () => void } {
		let resolve: () => void = () => undefined;
		const promise = new Promise<void>((r) => {
			resolve = r;
		});
		return { promise, resolve };
	}

	/** Lets every queued promise continuation run, so a request that is not blocked gets as far as it can. */
	async function settle(): Promise<void> {
		for (let i = 0; i < 100; i++) await Promise.resolve();
	}

	/** The file's in-memory lock, as its module mock defines it: calls with one key run one after another. */
	async function lockMutex<T>(key: string, fn: () => Promise<T>): Promise<{ acquired: true; value: T }> {
		const prior = purchaseLockTails.get(key) ?? Promise.resolve();
		let release: () => void = () => undefined;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		purchaseLockTails.set(key, prior.then(() => mine));
		await prior;
		try {
			return { acquired: true, value: await fn() };
		} finally {
			release();
		}
	}

	/** The file's in-memory lease, as its module mock defines it, handing `fn` the holder `holder-1`. */
	async function leaseMutex<T>(
		key: string,
		fn: (lease: { key: string; holder: string }) => Promise<T>,
	): Promise<{ acquired: true; value: T }> {
		const prior = purchaseLease.tails.get(key) ?? Promise.resolve();
		let release: () => void = () => undefined;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		purchaseLease.tails.set(key, prior.then(() => mine));
		await prior;
		try {
			return { acquired: true, value: await fn({ key, holder: "holder-1" }) };
		} finally {
			release();
		}
	}

	/**
	 * Wraps the in-memory lock and lease so each records when it is taken and given back. Answers the log,
	 * as `lock+ lease+ lease- lock-` entries with their keys.
	 */
	function recordNesting(): string[] {
		const log: string[] = [];
		vi.mocked(withPurchaseLock).mockImplementation((key, fn) =>
			lockMutex(key, async () => {
				log.push(`lock+ ${key}`);
				try {
					return await fn();
				} finally {
					log.push(`lock- ${key}`);
				}
			}),
		);
		vi.mocked(withPurchaseLease).mockImplementation((key, fn) =>
			leaseMutex(key, async (l) => {
				log.push(`lease+ ${key}`);
				try {
					return await fn(l);
				} finally {
					log.push(`lease- ${key}`);
				}
			}),
		);
		return log;
	}

	/** Holds the in-memory `org-plan:org-1` lease, as another request would, until the returned function runs. */
	async function holdOrgPlanLease(): Promise<{ release: () => Promise<void> }> {
		const held = deferred();
		const holding = withPurchaseLease("org-plan:org-1", () => held.promise);
		await settle();
		return {
			release: async () => {
				held.resolve();
				await holding;
			},
		};
	}

	/** Queues the trial's three database reads and writes: an unused trial flag, no live org, the stamp. */
	function trialEligible(): void {
		db.queue.push([{ proTrialConsumedAt: null }]);
		db.queue.push([]);
		db.queue.push([]);
	}

	beforeEach(() => {
		// Back to the in-memory mutexes: a test that wraps them (`recordNesting`), or queued a busy answer it
		// never consumed, must not leak into the next.
		vi.mocked(withPurchaseLock).mockReset();
		vi.mocked(withPurchaseLock).mockImplementation(lockMutex);
		vi.mocked(withPurchaseLease).mockReset();
		vi.mocked(withPurchaseLease).mockImplementation(leaseMutex);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1", stripeSubscriptionId: null, status: "none", currentPeriodEnd: null } as never);
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue(minted);
		stripe.checkout.sessions.create.mockResolvedValue({ id: "cs_sess_1", url: "https://checkout.test/sess" });
		stripe.checkout.sessions.expire.mockResolvedValue({ id: "cs_sess_1", status: "expired" });
	});

	describe("C25 — one order on every new pod: the advisory key outside, the lease inside, released in reverse", () => {
		it("createSubscriptionIntent", async () => {
			const log = recordNesting();

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_org" });

			expect(log).toEqual(["lock+ org-plan:org-1", "lease+ org-plan:org-1", "lease- org-plan:org-1", "lock- org-plan:org-1"]);
		});

		it("createCheckoutSession", async () => {
			const log = recordNesting();

			await expect(createCheckoutSession("pro")).resolves.toEqual({ url: "https://checkout.test/sess" });

			expect(log).toEqual(["lock+ org-plan:org-1", "lease+ org-plan:org-1", "lease- org-plan:org-1", "lock- org-plan:org-1"]);
		});

		it("the trial takes the lease alone: it had no advisory key to keep", async () => {
			trialEligible();
			const log = recordNesting();

			await startProTrial();

			expect(log).toEqual(["lease+ org-plan:org-1", "lease- org-plan:org-1"]);
			expect(withPurchaseLock).not.toHaveBeenCalled();
		});

		it("a lease that stays busy past its wait refuses the intent with the in-progress copy, and no Stripe write is made", async () => {
			vi.mocked(withPurchaseLease).mockResolvedValueOnce({ acquired: false });

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: PURCHASE_IN_PROGRESS });
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(stripe.customers.update).not.toHaveBeenCalled();
		});
	});

	describe("C26 (the lease half) — the trial waits while the org-plan: lease is held", () => {
		it("starts no trial until the holder gives the lease back", async () => {
			trialEligible();
			stripe.subscriptions.create.mockResolvedValue({ id: "sub_trial" });
			const other = await holdOrgPlanLease();

			const trial = startProTrial();
			await settle();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();

			await other.release();
			await trial;
			expect(stripe.subscriptions.create).toHaveBeenCalledTimes(1);
			expect(syncSubscriptionToBilling).toHaveBeenCalledWith({ id: "sub_trial" });
		});

		it("an intent waits on a trial's lease the same way", async () => {
			const other = await holdOrgPlanLease();

			const intent = createSubscriptionIntent("pro");
			await settle();
			expect(stripe.subscriptions.list).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();

			await other.release();
			await expect(intent).resolves.toMatchObject({ clientSecret: "cs_org" });
		});

		it("a trial whose lease is lost before its mint starts nothing, and says the purchase was stopped", async () => {
			trialEligible();
			purchaseLease.renewLease.mockResolvedValue(false);

			await expect(startProTrial()).rejects.toThrow(PURCHASE_STOPPED);
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(syncSubscriptionToBilling).not.toHaveBeenCalled();
		});
	});

	describe("createSubscriptionIntent: the fence, the mint deadline, the gate and the close-out (ADR 0002 §4.4 rules 1–4)", () => {
		it("mints through the purchase client, with a holder-named idempotency key, after a renewal that demands the mint deadline", async () => {
			const purchaseClient = makeStripe();
			purchaseClient.subscriptions.create.mockResolvedValue(minted);
			vi.mocked(getPurchaseStripe).mockReturnValue(purchaseClient as never);

			await expect(createSubscriptionIntent("pro")).resolves.toMatchObject({ clientSecret: "cs_org", subscriptionId: "sub_org" });

			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(purchaseClient.subscriptions.create).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_1", metadata: { organization_id: "org-1" } }),
				{ idempotencyKey: "mint-org-plan:org-1-holder-1" },
			);
			const createdAt = purchaseClient.subscriptions.create.mock.invocationCallOrder[0];
			const before = purchaseLease.renewLease.mock.calls.filter(
				(_, i) => purchaseLease.renewLease.mock.invocationCallOrder[i] < createdAt,
			);
			expect(before.at(-1)).toEqual([{ key: "org-plan:org-1", holder: "holder-1" }, MINT_DEADLINE_MS]);
		});

		it("a mint deadline that is not met mints nothing, and says the purchase was stopped", async () => {
			purchaseLease.renewLease.mockImplementation(async (_lease, min) => (min ?? 0) < MINT_DEADLINE_MS);

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: PURCHASE_STOPPED });
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("the sweep's writes run behind the fence: a lease lost before its cancel stops the purchase before any mint", async () => {
			stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => ({
				data:
					params.status === "incomplete"
						? [{ id: "sub_old", status: "incomplete", metadata: { organization_id: "org-1" }, latest_invoice: "in_old", items: PLAN_ITEMS }]
						: [],
				has_more: false,
			}));
			purchaseLease.renewLease.mockResolvedValue(false);

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: PURCHASE_STOPPED });
			expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("C20 (the request's half): a gate that finds the lease lost hands out no secret; its only writes are the void and the stamped cancel", async () => {
			purchaseLease.renewLease.mockImplementation(async () => stripe.subscriptions.create.mock.calls.length === 0);

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: PURCHASE_IN_PROGRESS });

			expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith("in_org");
			expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_org", {
				cancellation_details: { comment: "alethia:closeout" },
			});
			expect(stripe.invoices.voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(
				stripe.subscriptions.cancel.mock.invocationCallOrder[0],
			);
			// The close-out renews nothing: the only renewal after the create is the gate itself.
			const afterCreate = purchaseLease.renewLease.mock.invocationCallOrder.filter(
				(order) => order > stripe.subscriptions.create.mock.invocationCallOrder[0],
			);
			expect(afterCreate).toHaveLength(1);
		});

		it("a gate whose renewal throws proves nothing: the subscription is closed out the same way", async () => {
			purchaseLease.renewLease.mockImplementation(async () => {
				if (stripe.subscriptions.create.mock.calls.length > 0) throw new Error("database unreachable");
				return true;
			});

			await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: PURCHASE_IN_PROGRESS });
			expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_org", {
				cancellation_details: { comment: "alethia:closeout" },
			});
		});

		it("a close-out that cannot prove its void cancels nothing, and alerts the operator", async () => {
			process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "org-platform";
			try {
				purchaseLease.renewLease.mockImplementation(async () => stripe.subscriptions.create.mock.calls.length === 0);
				stripe.invoices.voidInvoice.mockRejectedValue(new Error("Stripe is unavailable"));
				stripe.invoices.retrieve.mockResolvedValue({ status: "open" });

				await expect(createSubscriptionIntent("pro")).resolves.toEqual({ error: PURCHASE_IN_PROGRESS });
				expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
				expect(emitAlertEvent).toHaveBeenCalledWith(
					"org-platform",
					"system.platform.payment_needs_support",
					expect.objectContaining({
						title: "An org-plan close-out could not cancel the subscription it minted",
						resource_id: "sub_org",
					}),
				);
			} finally {
				delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
			}
		});

		it("Stripe's answer with no client secret is closed out before the error is thrown", async () => {
			stripe.subscriptions.create.mockResolvedValue({ id: "sub_org", latest_invoice: { id: "in_org", confirmation_secret: null } });

			await expect(createSubscriptionIntent("pro")).rejects.toThrow(/did not return a payment client secret/);
			expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_org", {
				cancellation_details: { comment: "alethia:closeout" },
			});
		});
	});

	describe("review of #6048: every fence is pinned, and an error after the sweep's cancel always leaves a trace", () => {
		/** Lose the lease at the FIRST renewal only, so a deleted first fence is caught by no later one. */
		function loseOnlyFirstRenewal(): void {
			purchaseLease.renewLease.mockImplementation(async () => purchaseLease.renewLease.mock.calls.length > 1);
		}

		it("the intent's fence before `ensureCustomer`: a lease lost there writes nothing to the customer", async () => {
			loseOnlyFirstRenewal();

			await expect(createSubscriptionIntent("pro", { billingEmail: "billing@example.test" })).resolves.toEqual({
				error: PURCHASE_STOPPED,
			});
			expect(stripe.customers.update).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("Checkout's fence before `ensureCustomer`: a lease lost there creates no customer", async () => {
			orgBilling.mockResolvedValue(null);
			loseOnlyFirstRenewal();

			await expect(createCheckoutSession("pro")).rejects.toThrow(PURCHASE_STOPPED);
			expect(stripe.customers.create).not.toHaveBeenCalled();
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		});

		it("the trial's first fence: a lease lost there creates no customer", async () => {
			trialEligible();
			orgBilling.mockResolvedValue(null);
			loseOnlyFirstRenewal();

			await expect(startProTrial()).rejects.toThrow(PURCHASE_STOPPED);
			expect(stripe.customers.create).not.toHaveBeenCalled();
			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		});

		it("the trial mints through the purchase client, with a holder-named key, after a renewal that demands the mint deadline", async () => {
			trialEligible();
			const purchaseClient = makeStripe();
			purchaseClient.subscriptions.create.mockResolvedValue({ id: "sub_trial" });
			vi.mocked(getPurchaseStripe).mockReturnValue(purchaseClient as never);

			await startProTrial();

			expect(stripe.subscriptions.create).not.toHaveBeenCalled();
			expect(purchaseClient.subscriptions.create).toHaveBeenCalledWith(
				expect.objectContaining({ trial_period_days: 30, metadata: { organization_id: "org-1" } }),
				{ idempotencyKey: "trial-org-plan:org-1-holder-1" },
			);
			const createdAt = purchaseClient.subscriptions.create.mock.invocationCallOrder[0];
			const before = purchaseLease.renewLease.mock.calls.filter(
				(_, i) => purchaseLease.renewLease.mock.invocationCallOrder[i] < createdAt,
			);
			expect(before.at(-1)).toEqual([{ key: "org-plan:org-1", holder: "holder-1" }, MINT_DEADLINE_MS]);
		});

		it("BLOCKER: a renewal that THROWS right after the sweep's cancel alerts, naming the subscription and its open invoice, and the error propagates", async () => {
			process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "org-platform";
			try {
				stripe.subscriptions.list.mockImplementation(async (params: { status?: string }) => ({
					data:
						params.status === "incomplete"
							? [{ id: "sub_old", status: "incomplete", metadata: { organization_id: "org-1" }, latest_invoice: "in_old", items: PLAN_ITEMS }]
							: [],
					has_more: false,
				}));
				const dbDown = new Error("connection terminated unexpectedly");
				purchaseLease.renewLease.mockImplementation(async () => {
					if (stripe.subscriptions.cancel.mock.calls.length > 0) throw dbDown;
					return true;
				});

				await expect(createSubscriptionIntent("pro")).rejects.toBe(dbDown);

				expect(stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_old");
				expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
				expect(stripe.subscriptions.create).not.toHaveBeenCalled();
				expect(emitAlertEvent).toHaveBeenCalledWith(
					"org-platform",
					"system.platform.payment_needs_support",
					expect.objectContaining({ resource_id: "sub_old", summary: expect.stringContaining("in_old") }),
				);
			} finally {
				delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
			}
		});
	});

	describe("createCheckoutSession: its session-level key, its 30-minute window, and the gate on its URL", () => {
		it("creates the session through the purchase client, keyed to the org at the session level, expiring 31 minutes out", async () => {
			const purchaseClient = makeStripe();
			purchaseClient.checkout.sessions.create.mockResolvedValue({ id: "cs_sess_1", url: "https://checkout.test/sess" });
			vi.mocked(getPurchaseStripe).mockReturnValue(purchaseClient as never);
			const before = Math.floor(Date.now() / 1000);

			await expect(createCheckoutSession("pro")).resolves.toEqual({ url: "https://checkout.test/sess" });

			const after = Math.floor(Date.now() / 1000);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
			const [params, options] = purchaseClient.checkout.sessions.create.mock.calls[0];
			expect(params.metadata).toEqual({ organization_id: "org-1" });
			expect(params.subscription_data.metadata).toEqual({ organization_id: "org-1" });
			expect(params.expires_at).toBeGreaterThanOrEqual(before + 31 * 60);
			expect(params.expires_at).toBeLessThanOrEqual(after + 31 * 60);
			expect(options).toEqual({ idempotencyKey: "checkout-org-plan:org-1-holder-1" });
			const createdAt = purchaseClient.checkout.sessions.create.mock.invocationCallOrder[0];
			const renewals = purchaseLease.renewLease.mock.calls.filter(
				(_, i) => purchaseLease.renewLease.mock.invocationCallOrder[i] < createdAt,
			);
			expect(renewals.at(-1)).toEqual([{ key: "org-plan:org-1", holder: "holder-1" }, MINT_DEADLINE_MS]);
		});

		it("C22: the renewal after the create matches no row — the URL is not returned, and the session is expired", async () => {
			purchaseLease.renewLease.mockImplementation(async () => stripe.checkout.sessions.create.mock.calls.length === 0);

			await expect(createCheckoutSession("pro")).rejects.toThrow(PURCHASE_IN_PROGRESS);

			expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_sess_1");
			expect(stripe.checkout.sessions.expire.mock.invocationCallOrder[0]).toBeGreaterThan(
				stripe.checkout.sessions.create.mock.invocationCallOrder[0],
			);
		});

		it("C22: an expire that fails is logged, and the URL is still never returned", async () => {
			purchaseLease.renewLease.mockImplementation(async () => stripe.checkout.sessions.create.mock.calls.length === 0);
			stripe.checkout.sessions.expire.mockRejectedValue(new Error("Stripe is unavailable"));

			await expect(createCheckoutSession("pro")).rejects.toThrow(PURCHASE_IN_PROGRESS);
			expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_sess_1");
		});

		it("a session Stripe returned with no URL is expired before the error is thrown", async () => {
			stripe.checkout.sessions.create.mockResolvedValue({ id: "cs_sess_1", url: null });

			await expect(createCheckoutSession("pro")).rejects.toThrow(/did not return a checkout URL/);
			expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_sess_1");
		});

		it("a lease lost before the create opens no session, and says the purchase was stopped", async () => {
			purchaseLease.renewLease.mockResolvedValue(false);

			await expect(createCheckoutSession("pro")).rejects.toThrow(PURCHASE_STOPPED);
			expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		});
	});
});

// ── A consumer's immediate-start consent (CRD art. 14(3), lib/billing/immediate-start.ts) ──────────
// Every Stripe purchase action refuses a consumer order without the request and the acknowledgement,
// BEFORE anything payable exists, and writes both on the order in the same action that mints.
describe("a consumer's immediate-start consent", () => {
	const CONSUMER: PreparedOrder = {
		...US_BUSINESS_PAYER,
		capacity: "consumer",
		authorityAttestation: null,
		billingCountry: "DE",
		billingState: null,
	};
	const RECORDED = expect.objectContaining({
		performanceStart: "immediate",
		proportionalChargeAcknowledgedAt: expect.any(Date),
		withdrawalPeriodEndsAt: expect.any(Date),
	});

	beforeEach(() => {
		vi.mocked(countBillableSeats).mockResolvedValue(1);
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_c",
			latest_invoice: { confirmation_secret: { client_secret: "cs_c" } },
		} as never);
	});

	it("the org-plan intent: refused without it, before the mint", async () => {
		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);

		await expect(createSubscriptionIntent("pro" as never)).rejects.toThrow(IMMEDIATE_START_REQUIRED_MESSAGE);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
		expect(recordPaidOrder).not.toHaveBeenCalled();
	});

	it("the org-plan intent: recorded on the order with it", async () => {
		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);

		await createSubscriptionIntent("pro" as never, { immediateStart: IMMEDIATE_START_CONSENT });
		expect(recordPaidOrder).toHaveBeenCalledWith(CONSUMER, expect.objectContaining({ productId: "pro" }), RECORDED);
	});

	it("an organization's org-plan order records none of it", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);

		await createSubscriptionIntent("pro" as never);
		expect(recordPaidOrder).toHaveBeenCalledWith(
			US_BUSINESS_PAYER,
			expect.objectContaining({ productId: "pro" }),
			{ performanceStart: null, proportionalChargeAcknowledgedAt: null, withdrawalPeriodEndsAt: null },
		);
	});

	it("the AI intent: refused without it, recorded with it", async () => {
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);
		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		await expect(createAiSubscriptionIntent("ai_plus")).rejects.toThrow(IMMEDIATE_START_REQUIRED_MESSAGE);
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();

		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		await createAiSubscriptionIntent("ai_plus", { immediateStart: IMMEDIATE_START_CONSENT });
		expect(recordPaidOrder).toHaveBeenCalledWith(CONSUMER, expect.objectContaining({ productId: "ai_plus" }), RECORDED);
	});

	it("the credit pack: refused without it before the invoice, recorded with it", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
		} as never);
		stripe.invoices.create.mockResolvedValue({ id: "in_c" } as never);
		stripe.invoiceItems.create.mockResolvedValue({} as never);
		stripe.invoices.finalizeInvoice.mockResolvedValue({
			id: "in_c",
			confirmation_secret: { client_secret: "ics_c" },
		} as never);

		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		await expect(createCreditPackIntent("m")).rejects.toThrow(IMMEDIATE_START_REQUIRED_MESSAGE);
		expect(stripe.invoices.create).not.toHaveBeenCalled();

		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		await createCreditPackIntent("m", { immediateStart: IMMEDIATE_START_CONSENT });
		expect(recordPaidOrder).toHaveBeenCalledWith(
			CONSUMER,
			expect.objectContaining({ productId: "ai_credits:m", periodDays: 0 }),
			RECORDED,
		);
	});

	it("hosted Checkout: refused without it, before the session", async () => {
		vi.mocked(preparePaidOrder).mockResolvedValueOnce(CONSUMER);
		orgBilling.mockResolvedValue({ stripeCustomerId: "cus_1" } as never);

		await expect(createCheckoutSession("pro" as never)).rejects.toThrow(IMMEDIATE_START_REQUIRED_MESSAGE);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it("create-a-team: a consumer is refused without it, and nothing is minted", async () => {
		const r = await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "NewCo",
			payer: { capacity: "consumer", billingCountry: "DE" },
		});

		expect(r).toEqual({ kind: "refused", message: IMMEDIATE_START_REQUIRED_MESSAGE });
		expect(stripe.customers.create).not.toHaveBeenCalled();
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("create-a-team: with it, the consent is stamped on the subscription (no order row exists yet)", async () => {
		db.queue.push([{ email: "owner@test.io", name: "Owner" }]);
		stripe.customers.create.mockResolvedValue({ id: "cus_new" } as never);

		const r = await createNewOrgSubscriptionIntent("pro" as never, {
			orgName: "NewCo",
			payer: { capacity: "consumer", billingCountry: "DE" },
			immediateStart: IMMEDIATE_START_CONSENT,
		});

		expect(r).toMatchObject({ kind: "intent" });
		const metadata = stripe.subscriptions.create.mock.calls[0][0].metadata;
		expect(metadata).toMatchObject({ created_by: "user-1", performance_start: "immediate" });
		expect(Number.isNaN(Date.parse(metadata.proportional_charge_acknowledged_at))).toBe(false);
	});
});

// ── The charge currency and a live subscription's lock ─────────────────────────────────────────
// A live subscription's currency wins over the declared country on every charge path, and a Stripe
// read that fails for any reason but "does not exist" refuses rather than guess (lib/billing/currency.ts).
// Each test names its own subscription id: the subscription cache is real here and keyed by id.
describe("the charge currency follows a live subscription's, and refuses when it cannot be read", () => {
	/** `subscriptions.retrieve` answering every id with a live subscription in `currency`. */
	function liveIn(currency: "usd" | "eur"): void {
		stripe.subscriptions.retrieve.mockImplementation(async (id: string) => ({ id, currency, status: "active" }) as never);
	}
	/** A Stripe error with `code`, as the SDK throws it. */
	function stripeError(code: string, statusCode: number): Error {
		return Object.assign(new Error(code), { code, statusCode });
	}
	const DE_PAYER: PreparedOrder = { ...US_BUSINESS_PAYER, billingCountry: "DE" };
	const UNCONFIRMED = /could not confirm your current subscription's billing currency/;
	// `clearAllMocks` keeps an implementation a test sets: put the default payer back for whoever is next.
	afterEach(() => {
		vi.mocked(preparePaidOrder).mockImplementation(async () => US_BUSINESS_PAYER);
	});

	it("an EU-declared org with a live USD plan buys an AI tier in USD", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "DE",
			status: "active",
			stripeSubscriptionId: "sub_lock_ai_usd",
			stripeSubscriptionEventAt: null,
		} as never);
		vi.mocked(preparePaidOrder).mockResolvedValue(DE_PAYER);
		liveIn("usd");
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_new",
			latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
		} as never);

		await createAiSubscriptionIntent("ai_plus");

		expect(stripe.subscriptions.create.mock.calls[0]?.[0]).toMatchObject({ currency: "usd" });
	});

	it("an EU-declared org with a live USD AI plan buys a credit pack in USD, at the USD amount", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "DE",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
			aiStripeSubscriptionId: "sub_lock_pack_usd",
			aiStripeSubscriptionEventAt: null,
		} as never);
		vi.mocked(preparePaidOrder).mockResolvedValue(DE_PAYER);
		liveIn("usd");
		stripe.invoices.create.mockResolvedValue({ id: "in_1" } as never);
		stripe.invoiceItems.create.mockResolvedValue({} as never);
		stripe.invoices.finalizeInvoice.mockResolvedValue({ id: "in_1", confirmation_secret: { client_secret: "ics_1" } } as never);

		await createCreditPackIntent("m");

		expect(stripe.invoices.create.mock.calls[0]?.[0]).toMatchObject({ currency: "usd" });
		expect(stripe.invoiceItems.create.mock.calls[0]?.[0]).toMatchObject({ amount: 5900, currency: "usd" });
	});

	it("a live subscription Stripe says does not exist binds nothing: the declared country decides", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "DE",
			status: "active",
			stripeSubscriptionId: "sub_lock_missing",
			stripeSubscriptionEventAt: null,
		} as never);
		vi.mocked(preparePaidOrder).mockResolvedValue(DE_PAYER);
		stripe.subscriptions.retrieve.mockRejectedValue(stripeError("resource_missing", 404));
		stripe.subscriptions.create.mockResolvedValue({
			id: "sub_new",
			latest_invoice: { confirmation_secret: { client_secret: "cs_new" } },
		} as never);

		await createAiSubscriptionIntent("ai_plus");

		expect(stripe.subscriptions.create.mock.calls[0]?.[0]).toMatchObject({ currency: "eur" });
	});

	it("the plan intent refuses, in words, when the live AI subscription cannot be read, and mints nothing", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "DE",
			status: "none",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
			aiStripeSubscriptionId: "sub_lock_unreadable_plan",
			aiStripeSubscriptionEventAt: null,
		} as never);
		stripe.subscriptions.retrieve.mockRejectedValue(stripeError("api_error", 503));

		const r = await createSubscriptionIntent("pro");

		expect(r).toEqual({ error: expect.stringMatching(UNCONFIRMED) });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("the AI tier intent refuses when the live plan subscription cannot be read, and mints nothing", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "DE",
			status: "active",
			stripeSubscriptionId: "sub_lock_unreadable_ai",
			stripeSubscriptionEventAt: null,
		} as never);
		stripe.subscriptions.retrieve.mockRejectedValue(stripeError("rate_limit", 429));

		// A typed result, not a throw: production hides a thrown message, so the sheet could not say it.
		await expect(createAiSubscriptionIntent("ai_plus")).resolves.toEqual({ error: expect.stringMatching(UNCONFIRMED) });
		expect(stripe.subscriptions.create).not.toHaveBeenCalled();
	});

	it("the credit pack refuses when the live AI subscription cannot be read, and invoices nothing", async () => {
		orgBilling.mockResolvedValue({
			stripeCustomerId: "cus_1",
			billingCountry: "DE",
			aiTier: "ai_plus",
			aiSubscriptionStatus: "active",
			aiStripeSubscriptionId: "sub_lock_unreadable_pack",
			aiStripeSubscriptionEventAt: null,
		} as never);
		stripe.subscriptions.retrieve.mockRejectedValue(new Error("socket hang up"));

		await expect(createCreditPackIntent("m")).resolves.toEqual({ error: expect.stringMatching(UNCONFIRMED) });
		expect(stripe.invoices.create).not.toHaveBeenCalled();
		expect(stripe.invoiceItems.create).not.toHaveBeenCalled();
	});
});
