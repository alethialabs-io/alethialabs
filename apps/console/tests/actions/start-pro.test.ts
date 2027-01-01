// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The plan hand-off's server half (app/server/actions/start-pro.ts), with its own module and a fake
// database, billing and authorization layer underneath. What is pinned:
//   - `readStartPro`: the price currency is the charge's decision (`displaySaleCurrency`), the VAT
//     basis follows the declared payer, and payer facts reach only someone who may buy;
//   - `startProFor`: a non-member organization is "not found", a page on another organization buys
//     nothing, and each refusal of the purchase comes back as the value the modal shows;
//   - `declareStartProPayer`: a VAT number the EU register refuses is a value, not a failure.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotOrgMemberError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";
import { PaidConversionNotAllowedError } from "@/lib/billing/eligibility";
import { PaidOrderRefusedError } from "@/lib/billing/paid-order";
import { DirectCardCheckoutRefusedError } from "@/lib/billing/provider/direct-card";
import { PurchaseRefusedError, VatNumberRefusedError } from "@/lib/billing/purchase-refusal";

/** A billing row's payer facts, as the fake `getOrgBilling` answers them. */
interface FakeBilling {
	payerCapacity: string;
	billingCountry: string;
	billingState: string | null;
}

/** The fake layer's state, set per test. */
interface FakeState {
	/** Answers of successive `.limit()`/awaited selects, in order. */
	selects: unknown[][];
	/** The organization the request resolves to. */
	actorOrg: string;
	/** The organizations the person may manage billing in. */
	mayBuy: Set<string>;
	/** What `getOrgBilling` answers. */
	billing: FakeBilling | null;
}

const h = vi.hoisted(() => {
	const state: FakeState = { selects: [], actorOrg: "", mayBuy: new Set(), billing: null };
	return state;
});

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }) }));
vi.mock("@/lib/auth/owner", () => ({
	getViewer: vi.fn(async () => ({ id: "u1", email: "ada@firma.de" })),
	getOwner: vi.fn(async () => "u1"),
}));
vi.mock("@/lib/db", () => {
	/** A select chain: awaiting it, or its `.limit()`, answers the next queued rows. */
	function chain(): unknown {
		const next = () => Promise.resolve(h.selects.shift() ?? []);
		const c: Record<string, unknown> = {
			select: () => c,
			from: () => c,
			innerJoin: () => c,
			where: () => c,
			orderBy: () => c,
			limit: () => next(),
			then: (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) => next().then(ok, err),
		};
		return c;
	}
	return { getServiceDb: () => chain() };
});
vi.mock("@/lib/billing/queries", () => ({
	getOrgPlanStanding: vi.fn(async () => ({ inForce: false, plan: "community" })),
	getOrgBilling: vi.fn(async () => h.billing),
}));
vi.mock("@/lib/billing/currency", () => ({ displaySaleCurrency: vi.fn(async () => "usd") }));
vi.mock("@/lib/authz/guard", () => ({
	authorizeInOrg: vi.fn(async (_action: "manage_billing", resource: { type: "billing" }, orgId: string) => {
		if (!h.mayBuy.has(orgId)) throw new ForbiddenError("manage_billing", resource, "no");
		return { userId: "u1", orgId };
	}),
	currentActor: vi.fn(async () => ({ userId: "u1", orgId: h.actorOrg })),
}));
vi.mock("@/app/server/actions/billing", () => ({
	createCheckoutSession: vi.fn(async () => ({ url: "https://checkout.stripe.test/s" })),
	getProOffer: vi.fn(async () => ({ kind: "none" })),
	startProTrial: vi.fn(async () => undefined),
}));
// The sale on now, as Stripe states it: a quote, and a price that is NOT the catalog's, so a figure
// read from the catalog instead would show.
vi.mock("@/lib/billing/pricing", () => ({
	getPlanPrice: vi.fn(async () => ({
		amounts: { usd: { minor: 2500, currency: "usd" }, eur: { minor: 2300, currency: "eur" } },
		currency: "usd",
		interval: "month",
		label: "$25 / seat / mo",
		priceQuote: "price_pro_now+price_meter_now",
	})),
}));
// The org's billable members, as `countBillableSeats` counts them: the modal's seats and the checkout's
// quantity both read this.
vi.mock("@/lib/billing/seats", () => ({ countBillableSeats: vi.fn(async () => 1) }));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));
// Stripe sells on this console (a key is configured), so the modal quotes what Stripe would charge.
vi.mock("@/lib/billing/config", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/config")>()),
	isStripeConfigured: () => true,
}));
vi.mock("@/app/server/actions/workspace", () => ({ setActiveOrganization: vi.fn(async () => undefined) }));
vi.mock("@/app/server/actions/legal", () => ({
	declarePayer: vi.fn(async () => ({ capacity: "organization", billingCountry: "DE" })),
	payerConversionStatus: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/billing/provider/direct-card", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/billing/provider/direct-card")>();
	return { ...actual, directCardCheckoutEnabled: vi.fn(() => true) };
});
vi.mock("@/lib/i18n/request-sentences", () => ({
	localizeForRequest: async (m: string) => m,
	requestLocale: async () => "en",
}));

import { createCheckoutSession, startProTrial } from "@/app/server/actions/billing";
import { PriceChangedError, SaleVersionMismatchError } from "@/lib/billing/sale-prices";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { alertOperator } from "@/lib/billing/operator-alert";
import { getPlanPrice, type LivePlanPrice } from "@/lib/billing/pricing";
import { declarePayer } from "@/app/server/actions/legal";
import { declareStartProPayer, readStartPro, startProFor } from "@/app/server/actions/start-pro";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import { displaySaleCurrency } from "@/lib/billing/currency";
import { saleSeatQuote } from "@/lib/billing/subscription-price";
import { directCardCheckoutEnabled } from "@/lib/billing/provider/direct-card";
import { countBillableSeats } from "@/lib/billing/seats";

const ORG_A = "00000000-0000-4000-8000-00000000000a";
/** The quote of the sale the mocked `getPlanPrice` reads, as the modal sends it back. */
const QUOTE = "price_pro_now+price_meter_now";
const ORG_B = "00000000-0000-4000-8000-00000000000b";

/** A billing row with a declared payer. */
function billingRow(capacity: "consumer" | "organization", country: string) {
	return { payerCapacity: capacity, billingCountry: country, billingState: null };
}

beforeEach(() => {
	vi.clearAllMocks();
	h.selects = [];
	h.actorOrg = ORG_A;
	h.mayBuy = new Set([ORG_A]);
	h.billing = null;
	vi.mocked(countBillableSeats).mockResolvedValue(1);
});

describe("readStartPro", () => {
	it("names why card checkout cannot start while it is switched off here, and nothing while it is on", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		expect((await readStartPro()).cardCheckoutRefusal).toBeNull();

		vi.mocked(directCardCheckoutEnabled).mockReturnValueOnce(false);
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		expect((await readStartPro()).cardCheckoutRefusal).toEqual(expect.any(String));
	});

	// The paid launch is held until configuration opens it: with every live key a production vault could
	// hold — the published e-shop number included — and no DIRECT_SALE_OPENS_ON, the REAL switch refuses,
	// so the modal offers no way to pay on any of these Sofia days.
	it.each(["2027-01-01", "2027-01-02", "2027-06-01"])(
		"offers no way to pay on %s while no first sale day is set (the real switch)",
		async (day) => {
			const actual = await vi.importActual<typeof import("@/lib/billing/provider/direct-card")>(
				"@/lib/billing/provider/direct-card",
			);
			const { LEGAL_ENTITY } = await vi.importActual<typeof import("@repo/legal/entity")>("@repo/legal/entity");
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(`${day}T12:00:00+02:00`));
			vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_unit");
			vi.stubEnv("STRIPE_CARD_CHECKOUT", "1");
			vi.stubEnv("NRA_ESHOP_NUMBER", LEGAL_ENTITY.eShopRegistrationNumber ?? "");
			vi.stubEnv("STRIPE_TAX_ENABLED", "true");
			vi.stubEnv("DIRECT_SALE_OPENS_ON", "");
			try {
				vi.mocked(directCardCheckoutEnabled).mockImplementationOnce(() => actual.directCardCheckoutEnabled());
				h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
				const view = await readStartPro();
				expect(view.cardCheckoutRefusal).toEqual(expect.any(String));
				expect(view.trialDays).toBeNull();
				expect(actual.directCardCheckoutStatus()).toEqual({ enabled: false, reason: "sale_day_unset" });
			} finally {
				vi.unstubAllEnvs();
				vi.useRealTimers();
			}
		},
	);

	it("prices in the charge's currency, not a guess from the address or the language", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		h.billing = billingRow("organization", "DE");
		vi.mocked(displaySaleCurrency).mockResolvedValueOnce("usd");

		const view = await readStartPro();
		expect(view.orgs[0]?.currency).toBe("usd");
		expect(displaySaleCurrency).toHaveBeenCalledWith(expect.objectContaining({ billingCountry: "DE" }), "DE");
	});

	it("shows the sale on now and carries its quote, so the purchase charges what was shown", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		vi.mocked(displaySaleCurrency).mockResolvedValueOnce("eur");
		const [row] = (await readStartPro()).orgs;
		expect(row).toMatchObject({ currency: "eur", priceCents: 2300, priceQuote: QUOTE });
	});

	// ONE PRICE (page looks 31 Dec and 1 Jan): the modal, the Billing plan card and the purchase quote
	// through ONE call, `saleSeatQuote` — what checkout would CHARGE, in the currency it charges in. Its
	// twin, for the card, is tests/lib/rpc/billing-summary-one-price.test.ts; both are fed the shape the
	// real `getPlanPrice` returns for an EU organization on a Stripe account whose Pro Price is USD only.
	it("an EU org on a USD-only Stripe price is quoted nothing: checkout could not charge euros", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		h.billing = billingRow("organization", "DE");
		vi.mocked(displaySaleCurrency).mockResolvedValueOnce("eur");
		// `getPlanPrice` on a USD-only Price: the euro figure is the catalogue's, so it carries no quote.
		const usdOnly: LivePlanPrice = {
			amounts: { usd: { minor: 2000, currency: "usd" }, eur: { minor: 1800, currency: "eur" } },
			currency: "usd",
			interval: "month",
			label: "$20 / seat / mo",
			priceQuote: null,
		};
		vi.mocked(getPlanPrice).mockResolvedValueOnce(usdOnly);
		const [row] = (await readStartPro()).orgs;
		// Never the catalogue's €18 that no checkout takes, and never the dollar figure either.
		expect(row).toMatchObject({ currency: "eur", priceCents: null, priceQuote: null, blocked: { kind: "unpriced", currency: "eur" } });
		expect(saleSeatQuote(usdOnly, "pro", "eur", true)).toBeNull();
	});

	it("quotes Stripe's euro price, with its quote, when the Price bills euros", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		vi.mocked(displaySaleCurrency).mockResolvedValueOnce("eur");
		const [row] = (await readStartPro()).orgs;
		expect(row).toMatchObject({ priceCents: 2300, priceQuote: QUOTE, blocked: null });
		expect(row?.priceCents).toBe(
			saleSeatQuote(
				{ amounts: { eur: { minor: 2300, currency: "eur" } }, priceQuote: QUOTE },
				"pro",
				"eur",
				true,
			)?.amount.minor,
		);
	});

	it("shows an EU consumer the price with VAT, and everyone else without", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		h.billing = billingRow("consumer", "IT");
		expect((await readStartPro()).orgs[0]?.consumerPrice).toBe(true);

		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		h.billing = billingRow("organization", "IT");
		expect((await readStartPro()).orgs[0]?.consumerPrice).toBe(false);
	});

	it("gives payer facts only to someone who may buy, and names an owner by name only", async () => {
		h.mayBuy = new Set();
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }], [{ name: null }]];
		h.billing = billingRow("organization", "DE");

		const [row] = (await readStartPro()).orgs;
		expect(row?.payer).toBeNull();
		expect(row?.blocked).toEqual({ kind: "not-owner", owner: null });
	});

	it("offers the purchase to a role that carries manage_billing, whatever it is called", async () => {
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		h.billing = billingRow("organization", "DE");

		const [row] = (await readStartPro()).orgs;
		expect(row?.blocked).toBeNull();
		expect(row?.payer).toEqual({ capacity: "organization", country: "DE", state: null });
	});
});

describe("startProFor", () => {
	it("refuses an organization the person is not a member of", async () => {
		vi.mocked(setActiveOrganization).mockRejectedValueOnce(new NotOrgMemberError());
		const result = await startProFor({ orgId: ORG_B, via: "checkout", priceQuote: QUOTE });
		expect(result).toMatchObject({ ok: false, error: { kind: "not-found" } });
		expect(createCheckoutSession).not.toHaveBeenCalled();
	});

	it("buys nothing when the page is on another organization than the one chosen", async () => {
		h.actorOrg = ORG_B;
		const result = await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
		expect(createCheckoutSession).not.toHaveBeenCalled();
		expect(startProTrial).not.toHaveBeenCalled();
	});

	it("opens checkout", async () => {
		expect(await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE })).toEqual({
			ok: true,
			data: { kind: "checkout", url: "https://checkout.stripe.test/s" },
		});
	});

	it.each([
		["terms_not_accepted", { kind: "terms" }],
		["capacity_not_declared", { kind: "needs-payer" }],
		["market_closed", { kind: "refused", reason: "market_closed" }],
	] as const)("maps the gate's %s", async (reason, expected) => {
		vi.mocked(createCheckoutSession).mockRejectedValueOnce(new PaidConversionNotAllowedError(reason, "No."));
		const result = await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE });
		expect(result).toMatchObject({ ok: true, data: expected });
	});

	it("asks for the billing address when the order needs it", async () => {
		vi.mocked(createCheckoutSession).mockRejectedValueOnce(new PaidOrderRefusedError("Add your address."));
		expect(await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE })).toMatchObject({
			ok: true,
			data: { kind: "needs-address", message: "Add your address." },
		});
	});

	it("returns the card-checkout refusal's sentence rather than a failure to retry", async () => {
		vi.mocked(createCheckoutSession).mockRejectedValueOnce(new DirectCardCheckoutRefusedError("card_checkout_disabled"));
		const result = await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
		expect(result.ok ? null : "message" in result.error ? result.error.message : null).toEqual(expect.any(String));
	});

	// PAY NOW IS CHARGED TODAY, FOR THE SEATS QUOTED (page look r5 §6, finding 1): the modal quoted
	// `seats` from the same count the checkout bills, and the modal's checkout never carries a free
	// month. `tests/actions/billing-subscription.test.ts` pins the order → Stripe params half.
	it.each([1, 3])("Pay now with %i seat(s): the quoted order is the order checkout is asked for", async (seats) => {
		vi.mocked(countBillableSeats).mockResolvedValue(seats);
		h.selects = [[{ id: ORG_A, slug: "acme", name: "Acme" }]];
		const [row] = (await readStartPro()).orgs;
		expect(row).toMatchObject({ seats, priceCents: 2500, currency: "usd", priceQuote: QUOTE });

		const result = await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE, seats: row?.seats });
		expect(result).toMatchObject({ ok: true, data: { kind: "checkout" } });
		expect(createCheckoutSession).toHaveBeenCalledWith(
			"pro",
			expect.objectContaining({ priceQuote: QUOTE, start: "pay-now" }),
		);
	});

	it("buys nothing when the seat count moved since the quote, and shows the new order", async () => {
		vi.mocked(countBillableSeats).mockResolvedValue(3);
		const result = await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE, seats: 2 });
		expect(result).toMatchObject({ ok: true, data: { kind: "price-changed", price: { seats: 3, priceCents: 2500 } } });
		expect(createCheckoutSession).not.toHaveBeenCalled();
	});

	it("keeps the free first month only on /start's server-started checkout", async () => {
		await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: SERVER_STARTED_SALE });
		expect(createCheckoutSession).toHaveBeenLastCalledWith(
			"pro",
			expect.objectContaining({ start: "first-month-free" }),
		);
	});

	it("sends the shown quote to the purchase, and /start's server-started marker as it is", async () => {
		await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE });
		expect(createCheckoutSession).toHaveBeenCalledWith("pro", expect.objectContaining({ priceQuote: QUOTE }));
		await startProFor({ orgId: ORG_A, via: "trial", priceQuote: QUOTE });
		expect(startProTrial).toHaveBeenCalledWith({ orgId: ORG_A, priceQuote: QUOTE });
		await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: SERVER_STARTED_SALE });
		expect(createCheckoutSession).toHaveBeenLastCalledWith(
			"pro",
			expect.objectContaining({ priceQuote: SERVER_STARTED_SALE }),
		);
	});

	it("refuses a call with no quote before anything is bought", async () => {
		// What a browser that left the field out sends; the type requires it, the wire cannot.
		const noQuote: Parameters<typeof startProFor>[0] = JSON.parse(JSON.stringify({ orgId: ORG_A, via: "checkout" }));
		const result = await startProFor(noQuote);
		expect(result.ok).toBe(false);
		expect(createCheckoutSession).not.toHaveBeenCalled();
	});

	it("answers a changed price with the price on sale now, buying nothing", async () => {
		vi.mocked(createCheckoutSession).mockRejectedValueOnce(new PriceChangedError());
		expect(await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: "price_pro_old" })).toMatchObject({
			ok: true,
			data: { kind: "price-changed", message: expect.any(String), price: { priceCents: 2500, priceQuote: QUOTE } },
		});
	});

	it("answers a trial refused on its price the same way, and a sale that cannot be made as unavailable", async () => {
		vi.mocked(startProTrial).mockResolvedValueOnce({ error: "The price changed.", priceChanged: true });
		expect(await startProFor({ orgId: ORG_A, via: "trial", priceQuote: "price_pro_old" })).toMatchObject({
			ok: true,
			data: { kind: "price-changed", message: "The price changed.", price: { priceQuote: QUOTE } },
		});
		vi.mocked(createCheckoutSession).mockRejectedValueOnce(new SaleVersionMismatchError("price_seat", "price_meter"));
		expect(await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: QUOTE })).toMatchObject({
			ok: true,
			data: { kind: "unavailable", message: expect.any(String) },
		});
	});

	it("answers unavailable, and tells the operator, when the price on sale now has no quote either", async () => {
		// Stripe states no price the modal can show (a lookup that failed, or a Price lacking a currency
		// option): offering the same figure again as a "new" one would refuse forever.
		vi.mocked(getPlanPrice).mockResolvedValueOnce({
			amounts: { usd: { minor: 2000, currency: "usd" } },
			currency: "usd",
			interval: "month",
			label: "$20 / seat / mo",
			priceQuote: null,
		});
		vi.mocked(createCheckoutSession).mockRejectedValueOnce(new PriceChangedError());
		expect(await startProFor({ orgId: ORG_A, via: "checkout", priceQuote: null })).toMatchObject({
			ok: true,
			data: { kind: "unavailable", message: expect.any(String) },
		});
		expect(alertOperator).toHaveBeenCalledWith(expect.objectContaining({ subject: { type: "price", id: "pro" } }));
	});

	it("returns a purchase refusal's own sentence", async () => {
		vi.mocked(startProTrial).mockRejectedValueOnce(
			new PurchaseRefusedError("Your account has already used its free Pro trial."),
		);
		expect(await startProFor({ orgId: ORG_A, via: "trial", priceQuote: QUOTE })).toMatchObject({
			ok: false,
			error: { kind: "conflict", message: "Your account has already used its free Pro trial." },
		});
	});
});

describe("declareStartProPayer", () => {
	const facts = {
		capacity: "organization" as const,
		billingCountry: "DE",
		authorityAttestation: "Founder",
		vatIdStatus: "given" as const,
		vatId: "DE123",
	};

	it("returns a refused VAT number as a value for the field", async () => {
		vi.mocked(declarePayer).mockRejectedValueOnce(new VatNumberRefusedError("VIES does not list it."));
		expect(await declareStartProPayer(facts, { orgId: ORG_A })).toEqual({
			ok: true,
			data: { kind: "vat-refused", message: "VIES does not list it." },
		});
	});

	it("declares on the named organization", async () => {
		expect(await declareStartProPayer(facts, { orgId: ORG_A })).toMatchObject({ ok: true, data: { kind: "declared" } });
		expect(declarePayer).toHaveBeenCalledWith(facts, { orgId: ORG_A });
	});

	it("answers with the price the declaration now decides: a French consumer pays in EUR, with VAT", async () => {
		// Before the declaration the request's country (the US) priced it in dollars; the declared
		// country now decides the currency, and the consumer capacity the VAT basis.
		vi.mocked(displaySaleCurrency).mockResolvedValueOnce("eur");
		vi.mocked(declarePayer).mockImplementationOnce(async () => {
			h.billing = billingRow("consumer", "FR");
			return { capacity: "consumer", billingCountry: "FR" };
		});
		const consumer = { capacity: "consumer" as const, billingCountry: "FR", authorityAttestation: null };

		const result = await declareStartProPayer(consumer, { orgId: ORG_A });
		expect(result).toMatchObject({
			ok: true,
			data: { kind: "declared", price: { currency: "eur", consumerPrice: true } },
		});
		expect(displaySaleCurrency).toHaveBeenCalledWith(expect.objectContaining({ billingCountry: "FR" }), "FR");
	});
});
