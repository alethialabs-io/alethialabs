// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";

/** The number the mocked package publishes on the imprint (LEGAL_ENTITY.eShopRegistrationNumber). */
const PUBLISHED = "RF0001234";

// A live sale needs the deploy's number to equal the published one; the real package publishes none
// until the NRA issues it, so the rule is measured against a package that publishes PUBLISHED.
vi.mock("@repo/legal/entity", async (importActual) => {
	const actual = await importActual<typeof import("@repo/legal/entity")>();
	return { ...actual, LEGAL_ENTITY: { ...actual.LEGAL_ENTITY, eShopRegistrationNumber: "RF0001234" } };
});
import {
	assertDirectCardCheckoutEnabled,
	DEFAULT_DIRECT_SALE_OPENS_ON,
	DIRECT_CARD_CHECKOUT_REFUSALS,
	DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE,
	DirectCardCheckoutRefusedError,
	type DirectCardCheckoutStatus,
	directCardCheckoutConfigured,
	directCardCheckoutEnabled,
	directCardCheckoutStatus,
	directSaleOpensOn,
	isDirectCardCheckoutRefusal,
	nraEshopNumber,
} from "@/lib/billing/provider/direct-card";

/** Noon in Sofia (UTC+2 in winter) on the given calendar day. */
function sofiaNoon(day: string): Date {
	return new Date(`${day}T10:00:00Z`);
}

/** An instant on the default first sale day, so the matrix below measures the keys alone. */
const OPEN = sofiaNoon("2027-01-02");
/** An instant the day before it. */
const DEC_31 = sofiaNoon("2026-12-31");

/** Every key a live sale needs, with the published number. */
const LIVE = {
	STRIPE_SECRET_KEY: "sk_live_x",
	STRIPE_CARD_CHECKOUT: "1",
	NRA_ESHOP_NUMBER: PUBLISHED,
	STRIPE_TAX_ENABLED: "true",
};

/** Every value the switch is tried with, and whether it counts as "on". */
const SWITCH_VALUES: ReadonlyArray<readonly [string | undefined, boolean]> = [
	[undefined, false],
	["", false],
	["0", false],
	["true", false],
	["yes", false],
	["11", false],
	["1", true],
	[" 1\n", true],
];

/** Every value the NRA number is tried with, and the trimmed number when it counts as set. */
const NUMBER_VALUES: ReadonlyArray<readonly [string | undefined, string | null]> = [
	[undefined, null],
	["", null],
	["   \n", null],
	["RF0001234", "RF0001234"],
	[" RF0001234 \n", "RF0001234"],
	["RF0009999", "RF0009999"],
	["12345678901", null],
	["RF 1*2", null],
];

/** Every Stripe key shape, and whether it is a TEST-mode key (the only waiver). */
const KEY_VALUES: ReadonlyArray<readonly [string | undefined, boolean]> = [
	[undefined, false],
	["", false],
	["sk_live_abc", false],
	["rk_live_abc", false],
	["pk_test_abc", false],
	["not-a-key", false],
	["sk_test_abc", true],
	["rk_test_abc", true],
	[" sk_test_abc\n", true],
];

/** Every value STRIPE_TAX_ENABLED is tried with, and whether it counts as "on" (exactly "true"). */
const TAX_VALUES: ReadonlyArray<readonly [string | undefined, boolean]> = [
	[undefined, false],
	["", false],
	["1", false],
	["TRUE", false],
	["true", true],
];

/** The error `fn` throws, or `null` when it returns. */
function caught(fn: () => void): unknown {
	try {
		fn();
		return null;
	} catch (err) {
		return err;
	}
}

/** The status the rule must give for one combination — the header of direct-card.ts, restated. */
function expectedStatus(
	on: boolean,
	trimmed: string | null,
	tax: boolean,
	testMode: boolean,
): DirectCardCheckoutStatus {
	if (on && trimmed === PUBLISHED && tax) return { enabled: true, basis: "configured", nraEshopNumber: trimmed };
	if (testMode) return { enabled: true, basis: "test_mode" };
	if (!on) return { enabled: false, reason: "card_checkout_disabled" };
	if (trimmed === null) return { enabled: false, reason: "nra_eshop_number_missing" };
	if (trimmed !== PUBLISHED) return { enabled: false, reason: "nra_eshop_number_unpublished" };
	return { enabled: false, reason: "stripe_tax_disabled" };
}

describe("directCardCheckoutStatus — every combination", () => {
	for (const [cardSwitch, on] of SWITCH_VALUES) {
		for (const [number, trimmed] of NUMBER_VALUES) {
			for (const [tax, taxOn] of TAX_VALUES) {
				for (const [key, testMode] of KEY_VALUES) {
					const env = {
						STRIPE_CARD_CHECKOUT: cardSwitch,
						NRA_ESHOP_NUMBER: number,
						STRIPE_TAX_ENABLED: tax,
						STRIPE_SECRET_KEY: key,
					};
					it(`switch=${JSON.stringify(cardSwitch)} number=${JSON.stringify(number)} tax=${JSON.stringify(tax)} key=${JSON.stringify(key)}`, () => {
						const expected = expectedStatus(on, trimmed, taxOn, testMode);
						expect(directCardCheckoutStatus(env, OPEN)).toEqual(expected);
						expect(directCardCheckoutEnabled(env, OPEN)).toBe(expected.enabled);
						expect(directCardCheckoutConfigured(env, OPEN)).toBe(
							expected.enabled && expected.basis === "configured",
						);
						const err = caught(() => assertDirectCardCheckoutEnabled(env, OPEN));
						expect(err instanceof DirectCardCheckoutRefusedError).toBe(!expected.enabled);
						expect(err === null).toBe(expected.enabled);
					});
				}
			}
		}
	}
});

describe("directCardCheckoutEnabled — the cases that matter", () => {
	it("is OFF by default: an empty environment refuses", () => {
		expect(directCardCheckoutStatus({})).toEqual({ enabled: false, reason: "card_checkout_disabled" });
	});

	it("refuses a live key with the switch on but no NRA e-shop number", () => {
		expect(
			directCardCheckoutStatus({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_CARD_CHECKOUT: "1" }),
		).toEqual({ enabled: false, reason: "nra_eshop_number_missing" });
	});

	it("refuses a live key with the NRA number but the switch off", () => {
		expect(
			directCardCheckoutStatus({ STRIPE_SECRET_KEY: "sk_live_x", NRA_ESHOP_NUMBER: PUBLISHED }),
		).toEqual({ enabled: false, reason: "card_checkout_disabled" });
	});

	it("refuses a live key with the switch and the number but Stripe Tax off — it would invoice with no VAT", () => {
		expect(
			directCardCheckoutStatus({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_CARD_CHECKOUT: "1", NRA_ESHOP_NUMBER: PUBLISHED }),
		).toEqual({ enabled: false, reason: "stripe_tax_disabled" });
	});

	it("opens a live key only with the switch, the number and Stripe Tax, on the first sale day", () => {
		expect(directCardCheckoutStatus(LIVE, OPEN)).toEqual({
			enabled: true,
			basis: "configured",
			nraEshopNumber: PUBLISHED,
		});
	});

	it("refuses a live key whose number is not the one the imprint publishes", () => {
		expect(
			directCardCheckoutStatus({
				STRIPE_SECRET_KEY: "sk_live_x",
				STRIPE_CARD_CHECKOUT: "1",
				NRA_ESHOP_NUMBER: "RF0009999",
				STRIPE_TAX_ENABLED: "true",
			}, OPEN),
		).toEqual({ enabled: false, reason: "nra_eshop_number_unpublished" });
	});

	it("the test-mode waiver is not the live configuration", () => {
		expect(directCardCheckoutEnabled({ STRIPE_SECRET_KEY: "sk_test_x" })).toBe(true);
		expect(directCardCheckoutConfigured({ STRIPE_SECRET_KEY: "sk_test_x" })).toBe(false);
	});

	it("waives the settings for a test-mode key, which cannot move money", () => {
		expect(directCardCheckoutStatus({ STRIPE_SECRET_KEY: "sk_test_x" })).toEqual({
			enabled: true,
			basis: "test_mode",
		});
	});
});

// The keys may sit in the vault ahead of time: the first sale day is what opens the checkout, at 00:00
// in Sofia, and one config value (DIRECT_SALE_OPENS_ON) moves it. Expected values are written by hand.
describe("the first sale day — no live sale before it", () => {
	it("defaults to 2 January 2027", () => {
		expect(DEFAULT_DIRECT_SALE_OPENS_ON).toBe("2027-01-02");
		expect(directSaleOpensOn({})).toBe("2027-01-02");
		expect(directSaleOpensOn({ DIRECT_SALE_OPENS_ON: " \n" })).toBe("2027-01-02");
	});

	it("refuses a fully configured live sale before the day, and today", () => {
		expect(directCardCheckoutStatus(LIVE, DEC_31)).toEqual({ enabled: false, reason: "sale_not_started" });
		expect(directCardCheckoutStatus(LIVE, sofiaNoon("2026-12-09"))).toEqual({
			enabled: false,
			reason: "sale_not_started",
		});
		expect(directCardCheckoutConfigured(LIVE, DEC_31)).toBe(false);
		expect(caught(() => assertDirectCardCheckoutEnabled(LIVE, DEC_31))).toMatchObject({ reason: "sale_not_started" });
	});

	it("opens at 00:00 Sofia, not at 00:00 UTC", () => {
		// Sofia is UTC+2 in January: 22:00Z on 1 Jan is midnight on 2 Jan there.
		expect(directCardCheckoutConfigured(LIVE, new Date("2027-01-01T21:59:59Z"))).toBe(false);
		expect(directCardCheckoutConfigured(LIVE, new Date("2027-01-01T22:00:00Z"))).toBe(true);
	});

	it("moves with DIRECT_SALE_OPENS_ON, both ways", () => {
		const early = { ...LIVE, DIRECT_SALE_OPENS_ON: "2026-12-15" };
		expect(directCardCheckoutConfigured(early, sofiaNoon("2026-12-14"))).toBe(false);
		expect(directCardCheckoutConfigured(early, sofiaNoon("2026-12-15"))).toBe(true);
		const late = { ...LIVE, DIRECT_SALE_OPENS_ON: " 2027-02-01 " };
		expect(directCardCheckoutConfigured(late, OPEN)).toBe(false);
		expect(directCardCheckoutConfigured(late, sofiaNoon("2027-02-01"))).toBe(true);
	});

	it.each(["2027-1-2", "02.01.2027", "2027-02-30", "2027-13-01", "tomorrow", "0"])(
		"fails closed on DIRECT_SALE_OPENS_ON=%j — never the default",
		(value) => {
			expect(directSaleOpensOn({ DIRECT_SALE_OPENS_ON: value })).toBeNull();
			expect(directCardCheckoutStatus({ ...LIVE, DIRECT_SALE_OPENS_ON: value }, sofiaNoon("2030-01-01"))).toEqual({
				enabled: false,
				reason: "sale_not_started",
			});
		},
	);

	it("is the last check: a missing key is named before the date", () => {
		expect(directCardCheckoutStatus({ ...LIVE, STRIPE_TAX_ENABLED: undefined }, DEC_31)).toEqual({
			enabled: false,
			reason: "stripe_tax_disabled",
		});
	});

	it("does not bind the test-mode waiver, which moves no money", () => {
		expect(directCardCheckoutStatus({ STRIPE_SECRET_KEY: "sk_test_x" }, DEC_31)).toEqual({
			enabled: true,
			basis: "test_mode",
		});
		expect(directCardCheckoutStatus({ ...LIVE, STRIPE_SECRET_KEY: "sk_test_x" }, DEC_31)).toEqual({
			enabled: true,
			basis: "test_mode",
		});
	});
});

describe("DirectCardCheckoutRefusedError", () => {
	it("carries the reason and only the user-safe message", () => {
		for (const reason of DIRECT_CARD_CHECKOUT_REFUSALS) {
			const err = new DirectCardCheckoutRefusedError(reason);
			expect(err.reason).toBe(reason);
			expect(err.message).toBe(DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE);
		}
		// The message names no setting, so a refusal shown to a customer leaks no configuration.
		expect(DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE).not.toMatch(/STRIPE|NRA|ESHOP|env/i);
	});

	it("is thrown with the status's reason", () => {
		const err = caught(() => assertDirectCardCheckoutEnabled({ STRIPE_CARD_CHECKOUT: "1" }));
		expect(err).toBeInstanceOf(DirectCardCheckoutRefusedError);
		expect(err).toMatchObject({ reason: "nra_eshop_number_missing", message: DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE });
	});
});

describe("isDirectCardCheckoutRefusal", () => {
	it("accepts exactly the closed set", () => {
		expect(isDirectCardCheckoutRefusal("card_checkout_disabled")).toBe(true);
		expect(isDirectCardCheckoutRefusal("nra_eshop_number_missing")).toBe(true);
		expect(isDirectCardCheckoutRefusal("nra_eshop_number_unpublished")).toBe(true);
		expect(isDirectCardCheckoutRefusal("stripe_tax_disabled")).toBe(true);
		expect(isDirectCardCheckoutRefusal("sale_not_started")).toBe(true);
		expect(isDirectCardCheckoutRefusal("market_closed")).toBe(false);
		expect(isDirectCardCheckoutRefusal(undefined)).toBe(false);
	});
});

describe("nraEshopNumber — the one reading of NRA_ESHOP_NUMBER", () => {
	it.each([
		[undefined, null],
		["", null],
		["  \n", null],
		[" RF0001234 \n", "RF0001234"],
		["12345678901", null],
		["RF 1*2", null],
	])("%j → %j", (value, expected) => {
		expect(nraEshopNumber({ NRA_ESHOP_NUMBER: value })).toBe(expected);
	});
});
