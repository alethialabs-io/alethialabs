// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE TEST-MODE SEAM in the paid-conversion gate (#5412, maintainer ruling 2026-10-03).
//
// Before the go-live `PAID_MARKETS` was empty, so `assertPaidConversionAllowed` refused every sale
// with `market_closed` — which also meant the release gate could never reach Stripe Elements, the order
// summary, the currency toggle or a hosted Checkout session. The ruling opens the market check for
// ONE configuration: a Stripe TEST secret key AND the gate-only flag. This file pins all four
// flag × key-mode cells through the gate itself, not through the helper alone, so the cells
// describe what a conversion actually gets.
//
// The cell that matters most is LIVE KEY + FLAG → refused. A copied env or a mistaken deploy that
// carries the flag into production must not turn into an open market.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the stubbed acceptance lookup returns: a row means the current Terms were accepted. */
let acceptanceRows: Array<{ id: string }> = [{ id: "accepted-1" }];

vi.mock("@/lib/db", () => {
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: () => Promise.resolve(acceptanceRows),
	};
	return { getServiceDb: () => chain };
});
// The threshold check reads the turnover totals; here no threshold is near, so the market is the
// only open question. Its own rules are pinned in tests/billing/turnover.test.ts.
const crossed = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("@/lib/billing/turnover", () => ({
	crossedThresholds: vi.fn(async () => crossed.value),
}));

import { paidMarketEnabled } from "@repo/legal/commerce";
import {
	assertPaidConversionAllowed,
	type PaidConversionContext,
	PaidConversionNotAllowedError,
	type PaidConversionRefusal,
	paidSalesOpen,
	TEST_MODE_MARKET_FLAG,
	testModeMarketOpen,
} from "@/lib/billing/eligibility";

const TEST_KEY = "sk_test_51Example";
const LIVE_KEY = "sk_live_51Example";

/**
 * A fully declared organization purchase, so the only open question is the market. Since #7324 that
 * includes the VAT-number answer: a German organization that has not said whether it has one is
 * refused before the market is asked.
 */
const DECLARED: PaidConversionContext = {
	userId: "u-1",
	organizationId: "org-1",
	capacity: "organization",
	billingCountry: "DE",
	vatIdGiven: false,
};

/** The refusal reason the gate throws for `ctx`, or "allowed" when it lets the sale through. */
async function verdict(
	ctx: PaidConversionContext = DECLARED,
): Promise<PaidConversionRefusal | "allowed"> {
	try {
		await assertPaidConversionAllowed(ctx);
		return "allowed";
	} catch (err) {
		if (err instanceof PaidConversionNotAllowedError) return err.reason;
		throw err;
	}
}

/** Sets (or unsets, with undefined) the two inputs the seam reads. */
function setEnv(key: string | undefined, flag: string | undefined): void {
	vi.stubEnv("STRIPE_SECRET_KEY", key);
	vi.stubEnv(TEST_MODE_MARKET_FLAG, flag);
}

beforeEach(() => {
	acceptanceRows = [{ id: "accepted-1" }];
	crossed.value = [];
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("the premise: the buyer's market is closed", () => {
	// The buyer below, a German business without a VAT number, is in no PAID_MARKETS cell and in no
	// direct-sale cell (there is no reverse charge without a VAT number), so every "refused" below is
	// the market check refusing, never a cell that happens to be open. Pin it so the four cells keep
	// meaning what they say.
	it("a German business without a VAT number is in no PAID_MARKETS cell", () => {
		expect(paidMarketEnabled("DE", "organization", false)).toBe(false);
	});
});

describe("the four flag × key-mode cells", () => {
	it("test key + flag → the market check is waived", async () => {
		setEnv(TEST_KEY, "1");
		expect(await verdict()).toBe("allowed");
	});

	it("test key, no flag → market_closed (every sandbox env and developer .env)", async () => {
		setEnv(TEST_KEY, undefined);
		expect(await verdict()).toBe("market_closed");
	});

	it("LIVE key + flag → market_closed (the flag can never open production)", async () => {
		setEnv(LIVE_KEY, "1");
		expect(await verdict()).toBe("market_closed");
	});

	it("live key, no flag → market_closed (production as it ships)", async () => {
		setEnv(LIVE_KEY, undefined);
		expect(await verdict()).toBe("market_closed");
	});
});

describe("the seam's edges stay closed", () => {
	it("refuses with the flag but no Stripe key at all", async () => {
		setEnv(undefined, "1");
		expect(await verdict()).toBe("market_closed");
	});

	it.each(["true", "yes", "0", " 1", ""])(
		"refuses a flag of %j — only exactly \"1\" opens it",
		async (flag) => {
			setEnv(TEST_KEY, flag);
			expect(await verdict()).toBe("market_closed");
		},
	);

	it.each(["rk_test_51Example", "sk_live_sk_test_", "xsk_test_1"])(
		"refuses %s — a key that only CONTAINS sk_test_, or a restricted key",
		async (key) => {
			setEnv(key, "1");
			expect(await verdict()).toBe("market_closed");
		},
	);

	it("reads the environment at call time, not at import", () => {
		setEnv(TEST_KEY, "1");
		expect(testModeMarketOpen()).toBe(true);
		setEnv(LIVE_KEY, "1");
		expect(testModeMarketOpen()).toBe(false);
	});
});

describe("only the MARKET check is waived", () => {
	// The gate run must walk the same declaration a customer does. A seam that skipped the earlier
	// doors would let the release gate pass a checkout no customer can reach.
	it("still refuses an account that has not accepted the current Terms", async () => {
		setEnv(TEST_KEY, "1");
		acceptanceRows = [];
		expect(await verdict()).toBe("terms_not_accepted");
	});

	it("still refuses an undeclared payer capacity", async () => {
		setEnv(TEST_KEY, "1");
		expect(await verdict({ ...DECLARED, capacity: null })).toBe("capacity_not_declared");
	});

	it("still refuses a missing billing country", async () => {
		setEnv(TEST_KEY, "1");
		expect(await verdict({ ...DECLARED, billingCountry: null })).toBe(
			"billing_country_missing",
		);
	});

	// #7324: every Early Access refusal is walked by the gate run too.
	it("still refuses an EU organization that has not said whether it has a VAT number", async () => {
		setEnv(TEST_KEY, "1");
		expect(await verdict({ ...DECLARED, vatIdGiven: null })).toBe("vat_status_not_declared");
	});

	it("still routes an EU business with a VAT number to the complimentary grant", async () => {
		setEnv(TEST_KEY, "1");
		expect(await verdict({ ...DECLARED, vatIdGiven: true })).toBe("complimentary_grant");
	});

	it("still refuses a US buyer with no state", async () => {
		setEnv(TEST_KEY, "1");
		expect(await verdict({ ...DECLARED, billingCountry: "US", vatIdGiven: null })).toBe(
			"state_missing",
		);
	});

	it("still refuses a sale that would cross a threshold", async () => {
		setEnv(TEST_KEY, "1");
		crossed.value = [
			{ counter: { id: "eu_cross_border_no_vat_id" }, assessment: { verdict: "stop", usage: 1.1 } },
		];
		expect(await verdict()).toBe("threshold_reached");
	});
});

// #6132 (F030): "is Pro on sale anywhere" — the upgrade sheet's first question — must agree with the
// gate in every cell, or the sheet would show the release gate "not on sale" while the gate itself
// would sell (losing the checkout leg), or show a customer a form the gate always refuses.
describe("paidSalesOpen agrees with the gate in every flag × key-mode cell", () => {
	it.each([
		[TEST_KEY, "1"],
		[TEST_KEY, undefined],
		[LIVE_KEY, "1"],
		[LIVE_KEY, undefined],
		[undefined, "1"],
	])("key %s, flag %s", async (key, flag) => {
		setEnv(key, flag);
		expect(paidSalesOpen()).toBe((await verdict()) === "allowed");
	});

	it("is open only for a test key with the flag while no cell is open", () => {
		setEnv(TEST_KEY, "1");
		expect(paidSalesOpen()).toBe(true);
		setEnv(LIVE_KEY, "1");
		expect(paidSalesOpen()).toBe(false);
	});
});

// #6132 (F032, D2-A): the hosted free tier is "Hobby" everywhere; "Community" names only the
// open-source edition, so the refusal a customer reads must not call their plan by it.
describe("the market_closed refusal names the free tier Hobby", () => {
	it("says Hobby, never Community", async () => {
		setEnv(LIVE_KEY, undefined);
		try {
			await assertPaidConversionAllowed(DECLARED);
			throw new Error("expected a market_closed refusal");
		} catch (err) {
			if (!(err instanceof PaidConversionNotAllowedError)) throw err;
			expect(err.message).toContain("Hobby stays free, with no time limit.");
			expect(err.message).not.toMatch(/Community/);
		}
	});
});
