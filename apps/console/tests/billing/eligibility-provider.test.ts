// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE MARKET PER PROVIDER in the paid-conversion gate (lib/billing/eligibility.ts, header).
//
// Before this, the gate read only the Stripe-era PAID_MARKETS, whatever the sale's provider: a Paddle
// checkout could never open (MOR_MARKETS was read by nothing), and the Stripe direct-sale cells were not
// consulted either. Each cell below is measured through `assertPaidConversionAllowed` itself, with every
// earlier door satisfied, so a verdict is about the market and not about a check that ran first.
//
// The cells that matter most are the ones that must stay CLOSED: a live Paddle key whatever else is set,
// and a Stripe deployment whose live direct sale is not configured (the direct-sale cells are a rule,
// not a list, so without that coupling every EU consumer would read "open" on a deployment that cannot
// sell — and the card-less trial would start there).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted((): { rows: unknown[] } => ({ rows: [{ id: "accepted-1" }] }));
vi.mock("@/lib/db", () => {
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: () => Promise.resolve(db.rows),
	};
	return { getServiceDb: () => chain };
});
const crossed = vi.hoisted((): { value: unknown[]; calls: number } => ({ value: [], calls: 0 }));
// A live direct sale needs NRA_ESHOP_NUMBER to equal the number the imprint publishes
// (LEGAL_ENTITY.eShopRegistrationNumber, null until the NRA issues it), so the live fixtures below run
// against a package that publishes theirs.
vi.mock("@repo/legal/entity", async (importActual) => {
	const actual = await importActual<typeof import("@repo/legal/entity")>();
	return { ...actual, LEGAL_ENTITY: { ...actual.LEGAL_ENTITY, eShopRegistrationNumber: "RF0001234" } };
});
vi.mock("@/lib/billing/turnover", () => ({
	crossedThresholds: vi.fn(async () => {
		crossed.calls += 1;
		return crossed.value;
	}),
}));

import { MOR_MARKETS } from "@repo/legal/mor-markets";
import { PAID_MARKETS } from "@repo/legal/commerce";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import {
	assertPaidConversionAllowed,
	marketOpen,
	type PaidConversionContext,
	PaidConversionNotAllowedError,
	type PaidConversionRefusal,
	paddleSandboxMarketOpen,
	paidSalesOpen,
	stripeTestModeSaleOpen,
	TEST_MODE_MARKET_FLAG,
} from "@/lib/billing/eligibility";
import { directCardCheckoutStatus } from "@/lib/billing/provider/direct-card";

/** A complete, coherent Paddle SANDBOX configuration (fake values of the right shapes). */
const PADDLE_SANDBOX: Readonly<Record<string, string>> = {
	PADDLE_ENVIRONMENT: "sandbox",
	PADDLE_API_KEY: "pdl_sdbx_apikey_example",
	PADDLE_WEBHOOK_SECRET: "pdl_ntfset_example",
	NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "test_example",
	PADDLE_PRICE_PRO: "pri_example",
	NEXT_PUBLIC_APP_URL: "https://console.example.test",
};

/** The same configuration on a LIVE key (and a live client token, so the config itself is coherent). */
const PADDLE_LIVE: Readonly<Record<string, string>> = {
	...PADDLE_SANDBOX,
	PADDLE_ENVIRONMENT: "live",
	PADDLE_API_KEY: "pdl_live_apikey_example",
	NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "live_example",
};

/**
 * A LIVE direct (Stripe, Alethia-as-seller) sale, fully configured, with the first sale day moved into
 * the past so the rows below measure the keys and not today's date (direct-card.test.ts measures the day).
 */
const STRIPE_DIRECT_LIVE: Readonly<Record<string, string>> = {
	STRIPE_SECRET_KEY: "sk_live_example",
	STRIPE_CARD_CHECKOUT: "1",
	NRA_ESHOP_NUMBER: "RF0001234",
	STRIPE_TAX_ENABLED: "true",
	DIRECT_SALE_OPENS_ON: "2026-01-01",
};

/** Every variable any cell below sets, cleared before each test so no cell leaks into the next. */
const ALL_NAMES = [
	...new Set([...Object.keys(PADDLE_SANDBOX), ...Object.keys(STRIPE_DIRECT_LIVE), "BILLING_PROVIDER", TEST_MODE_MARKET_FLAG]),
];

/** Sets every variable in `env` for this test. */
function setEnv(env: Readonly<Record<string, string | undefined>>): void {
	for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

const BG_CONSUMER: PaidConversionContext = {
	userId: "u-1",
	organizationId: "org-1",
	capacity: "consumer",
	billingCountry: "BG",
};

/** The refusal reason the gate throws for `ctx`, or "allowed". */
async function verdict(ctx: PaidConversionContext): Promise<PaidConversionRefusal | "allowed"> {
	try {
		await assertPaidConversionAllowed(ctx);
		return "allowed";
	} catch (err) {
		if (err instanceof PaidConversionNotAllowedError) return err.reason;
		throw err;
	}
}

beforeEach(() => {
	db.rows = [{ id: "accepted-1" }];
	crossed.value = [];
	crossed.calls = 0;
	for (const name of ALL_NAMES) vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("the premise", () => {
	it("no table cell is open, and the seller is not VAT-registered", () => {
		expect(MOR_MARKETS).toHaveLength(0);
		expect(PAID_MARKETS).toHaveLength(0);
		expect(LEGAL_ENTITY.vatRegistered).toBe(false);
	});
});

describe("Paddle: MOR_MARKETS, and the sandbox waiver", () => {
	const paddle: PaidConversionContext = { ...BG_CONSUMER, provider: "paddle" };

	it("is closed with no configuration — MOR_MARKETS is empty", async () => {
		expect(await verdict(paddle)).toBe("market_closed");
	});

	it("opens for a complete sandbox configuration", async () => {
		setEnv(PADDLE_SANDBOX);
		expect(paddleSandboxMarketOpen()).toBe(true);
		expect(await verdict(paddle)).toBe("allowed");
	});

	it("never opens for a LIVE key, whatever the environment variable says", async () => {
		setEnv(PADDLE_LIVE);
		expect(await verdict(paddle)).toBe("market_closed");
		setEnv({ PADDLE_ENVIRONMENT: "sandbox" });
		expect(paddleSandboxMarketOpen()).toBe(false);
		expect(await verdict(paddle)).toBe("market_closed");
	});

	it("refuses a sandbox key declared as live — the config does not load", () => {
		setEnv({ ...PADDLE_SANDBOX, PADDLE_ENVIRONMENT: "live" });
		expect(paddleSandboxMarketOpen()).toBe(false);
	});

	it("refuses a sandbox key whose configuration is incomplete", () => {
		setEnv({ ...PADDLE_SANDBOX, PADDLE_PRICE_PRO: undefined });
		expect(paddleSandboxMarketOpen()).toBe(false);
		setEnv({ ...PADDLE_SANDBOX, PADDLE_PRICE_PRO: "pri_example", NEXT_PUBLIC_PADDLE_CLIENT_TOKEN: "live_example" });
		expect(paddleSandboxMarketOpen()).toBe(false);
	});

	it.each(["pdl_live_apikey_sdbx", "xpdl_sdbx_apikey_1", "sk_test_1", ""])(
		"refuses an API key of %j",
		(key) => {
			setEnv({ ...PADDLE_SANDBOX, PADDLE_API_KEY: key });
			expect(paddleSandboxMarketOpen()).toBe(false);
		},
	);

	it("the Stripe waiver does not open a Paddle sale", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example", [TEST_MODE_MARKET_FLAG]: "1" });
		expect(await verdict(paddle)).toBe("market_closed");
	});

	it("the Paddle sandbox does not open a Stripe sale", async () => {
		setEnv(PADDLE_SANDBOX);
		expect(await verdict({ ...BG_CONSUMER, provider: "stripe" })).toBe("market_closed");
	});

	it("skips the seller-side checks: no complimentary grant, no thresholds (Paddle is the seller)", async () => {
		setEnv(PADDLE_SANDBOX);
		crossed.value = [{ counter: { id: "eu_cross_border_no_vat_id" } }];
		const euBusiness: PaidConversionContext = {
			...paddle,
			capacity: "organization",
			billingCountry: "DE",
			vatIdGiven: true,
		};
		expect(await verdict(euBusiness)).toBe("allowed");
		expect(crossed.calls).toBe(0);
		// The same buyer through Stripe is still routed to the complimentary grant.
		expect(await verdict({ ...euBusiness, provider: "stripe" })).toBe("complimentary_grant");
	});

	it("still asks every declaration door first", async () => {
		setEnv(PADDLE_SANDBOX);
		expect(await verdict({ ...paddle, capacity: null })).toBe("capacity_not_declared");
		expect(await verdict({ ...paddle, billingCountry: null })).toBe("billing_country_missing");
		expect(await verdict({ ...paddle, billingCountry: "US" })).toBe("state_missing");
		db.rows = [];
		expect(await verdict(paddle)).toBe("terms_not_accepted");
	});
});

describe("Stripe: the direct-sale cells, only while a live direct sale is configured", () => {
	const stripe: PaidConversionContext = { ...BG_CONSUMER, provider: "stripe" };

	it("is closed on a live key with direct card checkout not configured", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_live_example" });
		expect(await verdict(stripe)).toBe("market_closed");
	});

	it.each([
		["the switch", "STRIPE_CARD_CHECKOUT"],
		["the NRA e-shop number", "NRA_ESHOP_NUMBER"],
		["Stripe Tax", "STRIPE_TAX_ENABLED"],
	])("is closed without %s", async (_label, name) => {
		setEnv({ ...STRIPE_DIRECT_LIVE, [name]: undefined });
		expect(await verdict(stripe)).toBe("market_closed");
	});

	it("a test key alone is not a live configuration (no flag → closed)", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example" });
		expect(await verdict(stripe)).toBe("market_closed");
	});

	it("opens exactly the direct-sale cells once configured", async () => {
		setEnv(STRIPE_DIRECT_LIVE);
		expect(await verdict(stripe)).toBe("allowed");
		expect(await verdict({ ...stripe, billingCountry: "DE" })).toBe("allowed");
		expect(await verdict({ ...stripe, billingCountry: "CH" })).toBe("market_closed");
		expect(await verdict({ ...stripe, billingCountry: "US", billingState: "CA" })).toBe("market_closed");
		const org: PaidConversionContext = { ...stripe, capacity: "organization" };
		expect(await verdict(org)).toBe("allowed");
		expect(await verdict({ ...org, billingCountry: "DE", vatIdGiven: false })).toBe("market_closed");
		expect(await verdict({ ...org, billingCountry: "US", billingState: "CA" })).toBe("allowed");
		expect(await verdict({ ...org, billingCountry: "CH" })).toBe("allowed");
	});

	// The commerce switch (`sellerVatRegistered`, lib/billing/seller-vat.ts) follows the live
	// configuration: an EU business with a VAT number is routed to the complimentary grant until a live
	// direct sale is configured, and sold to (reverse charge) from the same deploy that opens checkout.
	it("routes an EU business with a VAT number to the grant until live, then sells to it", async () => {
		const euBusiness: PaidConversionContext = {
			...stripe,
			capacity: "organization",
			billingCountry: "DE",
			vatIdGiven: true,
		};
		setEnv({ STRIPE_SECRET_KEY: "sk_live_example" });
		expect(await verdict(euBusiness)).toBe("complimentary_grant");
		setEnv({ ...STRIPE_DIRECT_LIVE, STRIPE_CARD_CHECKOUT: undefined });
		expect(await verdict(euBusiness)).toBe("complimentary_grant");
		setEnv(STRIPE_DIRECT_LIVE);
		expect(await verdict(euBusiness)).toBe("allowed");
	});

	it("stays closed when the deploy's NRA number is not the published one", async () => {
		setEnv({ ...STRIPE_DIRECT_LIVE, NRA_ESHOP_NUMBER: "RF0009999" });
		expect(directCardCheckoutStatus()).toEqual({ enabled: false, reason: "nra_eshop_number_unpublished" });
		expect(await verdict(stripe)).toBe("market_closed");
	});

	it("keeps the release gate's waiver (test key + flag)", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example", [TEST_MODE_MARKET_FLAG]: "1" });
		expect(await verdict({ ...stripe, billingCountry: "CH" })).toBe("allowed");
	});

	it("still counts the thresholds for a direct sale", async () => {
		setEnv(STRIPE_DIRECT_LIVE);
		crossed.value = [{ counter: { id: "eu_cross_border_no_vat_id" } }];
		expect(await verdict(stripe)).toBe("threshold_reached");
	});
});

describe("Stripe: a Stripe-direct TEST deployment opens the direct-sale cells without the flag", () => {
	const stripe: PaidConversionContext = { ...BG_CONSUMER, provider: "stripe" };

	it.each(["sk_test_example", "rk_test_example"])(
		"%s with BILLING_PROVIDER=stripe opens exactly the cells a live direct sale opens",
		async (key) => {
			setEnv({ STRIPE_SECRET_KEY: key, BILLING_PROVIDER: "stripe" });
			expect(stripeTestModeSaleOpen()).toBe(true);
			expect(await verdict(stripe)).toBe("allowed");
			expect(await verdict({ ...stripe, billingCountry: "DE" })).toBe("allowed");
			// The direct-sale rule's refusals stand: no consumer outside the EU, no EU business that
			// declared no VAT number outside Bulgaria. Only the flag opens those.
			expect(await verdict({ ...stripe, billingCountry: "CH" })).toBe("market_closed");
			expect(await verdict({ ...stripe, billingCountry: "US", billingState: "CA" })).toBe("market_closed");
			const org: PaidConversionContext = { ...stripe, capacity: "organization" };
			expect(await verdict(org)).toBe("allowed");
			expect(await verdict({ ...org, billingCountry: "DE", vatIdGiven: false })).toBe("market_closed");
		},
	);

	it("never with a live key, whatever the provider says", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_live_example", BILLING_PROVIDER: "stripe" });
		expect(stripeTestModeSaleOpen()).toBe(false);
		expect(await verdict(stripe)).toBe("market_closed");
		setEnv({ STRIPE_SECRET_KEY: "rk_live_example", BILLING_PROVIDER: "stripe" });
		expect(await verdict(stripe)).toBe("market_closed");
	});

	it("not without BILLING_PROVIDER=stripe: a test key alone is every developer's .env", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example" });
		expect(stripeTestModeSaleOpen()).toBe(false);
		expect(await verdict(stripe)).toBe("market_closed");
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example", BILLING_PROVIDER: "paddle" });
		expect(stripeTestModeSaleOpen()).toBe(false);
		expect(await verdict(stripe)).toBe("market_closed");
	});

	it("still counts the thresholds", async () => {
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example", BILLING_PROVIDER: "stripe" });
		crossed.value = [{ counter: { id: "eu_cross_border_no_vat_id" } }];
		expect(await verdict(stripe)).toBe("threshold_reached");
	});

	// One reading of "a key that moves no money": the direct-card switch's test basis and this waiver.
	it("agrees with the direct-card switch's test-mode basis about which keys are test keys", () => {
		for (const key of ["sk_test_x", "rk_test_x", "sk_live_x", "rk_live_x", "pk_test_x", ""]) {
			setEnv({ STRIPE_SECRET_KEY: key, BILLING_PROVIDER: "stripe" });
			const status = directCardCheckoutStatus();
			const testBasis = status.enabled && status.basis === "test_mode";
			expect(stripeTestModeSaleOpen()).toBe(testBasis);
		}
	});
});

describe("the provider defaults to BILLING_PROVIDER", () => {
	it("reads the sales provider when the context names none", async () => {
		setEnv({ ...PADDLE_SANDBOX, BILLING_PROVIDER: "paddle" });
		expect(await verdict(BG_CONSUMER)).toBe("allowed");
		setEnv({ BILLING_PROVIDER: "stripe" });
		expect(await verdict(BG_CONSUMER)).toBe("market_closed");
	});

	it("an explicit provider wins over BILLING_PROVIDER", async () => {
		setEnv({ ...PADDLE_SANDBOX, BILLING_PROVIDER: "paddle" });
		expect(await verdict({ ...BG_CONSUMER, provider: "stripe" })).toBe("market_closed");
	});

	it("no provider keeps the pre-provider rule: PAID_MARKETS and the Stripe waiver only", async () => {
		setEnv({ ...PADDLE_SANDBOX, ...STRIPE_DIRECT_LIVE });
		expect(await verdict({ ...BG_CONSUMER, provider: null })).toBe("market_closed");
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example", [TEST_MODE_MARKET_FLAG]: "1" });
		expect(await verdict({ ...BG_CONSUMER, provider: null })).toBe("allowed");
	});
});

// The paid launch is held until configuration opens it: there is no default first sale day, so with every
// live key set and DIRECT_SALE_OPENS_ON unset, no day of the year opens Pro — on the day an earlier
// default would have opened it, the day before, or months later. The clock is the real reading here.
describe("paidSalesOpen with no first sale day set", () => {
	afterEach(() => vi.useRealTimers());

	it.each(["2027-01-01", "2027-01-02", "2027-06-01"])("is closed on %s (Sofia) with every live key", async (day) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		for (const time of ["00:00:00", "12:00:00", "23:59:59"]) {
			vi.setSystemTime(new Date(`${day}T${time}+02:00`));
			setEnv({ ...STRIPE_DIRECT_LIVE, DIRECT_SALE_OPENS_ON: "", BILLING_PROVIDER: "stripe" });
			expect(directCardCheckoutStatus()).toEqual({ enabled: false, reason: "sale_day_unset" });
			expect(paidSalesOpen()).toBe(false);
			expect(await verdict({ ...BG_CONSUMER, provider: "stripe" })).toBe("market_closed");
		}
	});

	it("still opens on the Stripe TEST-mode waiver, so test environments exercise checkout", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2027-01-02T12:00:00+02:00"));
		setEnv({ STRIPE_SECRET_KEY: "sk_test_example", BILLING_PROVIDER: "stripe", DIRECT_SALE_OPENS_ON: "" });
		expect(stripeTestModeSaleOpen()).toBe(true);
		expect(paidSalesOpen()).toBe(true);
		expect(await verdict({ ...BG_CONSUMER, provider: "stripe" })).toBe("allowed");
	});
});

describe("paidSalesOpen agrees with the provider's market", () => {
	it.each<[string, Readonly<Record<string, string | undefined>>, boolean]>([
		["no provider, nothing set", {}, false],
		["paddle, nothing set", { BILLING_PROVIDER: "paddle" }, false],
		["paddle sandbox", { ...PADDLE_SANDBOX, BILLING_PROVIDER: "paddle" }, true],
		["paddle live", { ...PADDLE_LIVE, BILLING_PROVIDER: "paddle" }, false],
		["stripe, live key, not configured", { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_live_x" }, false],
		["stripe, direct sale configured", { ...STRIPE_DIRECT_LIVE, BILLING_PROVIDER: "stripe" }, true],
		["stripe, every live key but no first sale day", { ...STRIPE_DIRECT_LIVE, DIRECT_SALE_OPENS_ON: undefined, BILLING_PROVIDER: "stripe" }, false],
		["stripe, every live key, blank first sale day", { ...STRIPE_DIRECT_LIVE, DIRECT_SALE_OPENS_ON: "", BILLING_PROVIDER: "stripe" }, false],
		["stripe, test key, no flag, no first sale day", { ...STRIPE_DIRECT_LIVE, STRIPE_SECRET_KEY: "sk_test_x", DIRECT_SALE_OPENS_ON: undefined, BILLING_PROVIDER: "stripe" }, true],
		["stripe, test key + flag", { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_x", [TEST_MODE_MARKET_FLAG]: "1" }, true],
		["stripe, test key, no flag", { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_x" }, true],
		["stripe, restricted test key", { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "rk_test_x" }, true],
		["paddle, a Stripe test key", { BILLING_PROVIDER: "paddle", STRIPE_SECRET_KEY: "sk_test_x" }, false],
		["stripe, paddle sandbox set", { ...PADDLE_SANDBOX, BILLING_PROVIDER: "stripe" }, false],
	])("%s → %s", async (_label, env, open) => {
		setEnv(env);
		expect(paidSalesOpen()).toBe(open);
		// And the gate agrees for a buyer in an open cell of every open provider.
		expect((await verdict(BG_CONSUMER)) === "allowed").toBe(open);
	});

	it("marketOpen is the gate's market question", () => {
		setEnv(STRIPE_DIRECT_LIVE);
		expect(marketOpen("stripe", "BG", "consumer", null)).toBe(true);
		expect(marketOpen("paddle", "BG", "consumer", null)).toBe(false);
		expect(marketOpen(null, "BG", "consumer", null)).toBe(false);
	});
});
