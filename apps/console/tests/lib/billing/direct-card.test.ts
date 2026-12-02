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
	DIRECT_CARD_CHECKOUT_REFUSALS,
	DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE,
	DirectCardCheckoutRefusedError,
	type DirectCardCheckoutStatus,
	directCardCheckoutConfigured,
	directCardCheckoutEnabled,
	directCardCheckoutStatus,
	isDirectCardCheckoutRefusal,
	nraEshopNumber,
} from "@/lib/billing/provider/direct-card";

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
						expect(directCardCheckoutStatus(env)).toEqual(expected);
						expect(directCardCheckoutEnabled(env)).toBe(expected.enabled);
						expect(directCardCheckoutConfigured(env)).toBe(expected.enabled && expected.basis === "configured");
						const err = caught(() => assertDirectCardCheckoutEnabled(env));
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

	it("opens a live key only with the switch, the number and Stripe Tax", () => {
		expect(
			directCardCheckoutStatus({
				STRIPE_SECRET_KEY: "sk_live_x",
				STRIPE_CARD_CHECKOUT: "1",
				NRA_ESHOP_NUMBER: PUBLISHED,
				STRIPE_TAX_ENABLED: "true",
			}),
		).toEqual({ enabled: true, basis: "configured", nraEshopNumber: PUBLISHED });
	});

	it("refuses a live key whose number is not the one the imprint publishes", () => {
		expect(
			directCardCheckoutStatus({
				STRIPE_SECRET_KEY: "sk_live_x",
				STRIPE_CARD_CHECKOUT: "1",
				NRA_ESHOP_NUMBER: "RF0009999",
				STRIPE_TAX_ENABLED: "true",
			}),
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
