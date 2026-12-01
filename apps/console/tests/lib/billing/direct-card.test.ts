// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
	assertDirectCardCheckoutEnabled,
	DIRECT_CARD_CHECKOUT_REFUSALS,
	DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE,
	DirectCardCheckoutRefusedError,
	type DirectCardCheckoutStatus,
	directCardCheckoutEnabled,
	directCardCheckoutStatus,
	isDirectCardCheckoutRefusal,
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
function expectedStatus(on: boolean, trimmed: string | null, testMode: boolean): DirectCardCheckoutStatus {
	if (on && trimmed !== null) return { enabled: true, basis: "configured", nraEshopNumber: trimmed };
	if (testMode) return { enabled: true, basis: "test_mode" };
	return { enabled: false, reason: on ? "nra_eshop_number_missing" : "card_checkout_disabled" };
}

describe("directCardCheckoutStatus — every combination", () => {
	for (const [cardSwitch, on] of SWITCH_VALUES) {
		for (const [number, trimmed] of NUMBER_VALUES) {
			for (const [key, testMode] of KEY_VALUES) {
				const env = {
					STRIPE_CARD_CHECKOUT: cardSwitch,
					NRA_ESHOP_NUMBER: number,
					STRIPE_SECRET_KEY: key,
				};
				it(`switch=${JSON.stringify(cardSwitch)} number=${JSON.stringify(number)} key=${JSON.stringify(key)}`, () => {
					const expected = expectedStatus(on, trimmed, testMode);
					expect(directCardCheckoutStatus(env)).toEqual(expected);
					expect(directCardCheckoutEnabled(env)).toBe(expected.enabled);
					const err = caught(() => assertDirectCardCheckoutEnabled(env));
					expect(err instanceof DirectCardCheckoutRefusedError).toBe(!expected.enabled);
					expect(err === null).toBe(expected.enabled);
				});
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
			directCardCheckoutStatus({ STRIPE_SECRET_KEY: "sk_live_x", NRA_ESHOP_NUMBER: "RF1" }),
		).toEqual({ enabled: false, reason: "card_checkout_disabled" });
	});

	it("opens a live key only with both settings", () => {
		expect(
			directCardCheckoutEnabled({ STRIPE_SECRET_KEY: "sk_live_x", STRIPE_CARD_CHECKOUT: "1", NRA_ESHOP_NUMBER: "RF1" }),
		).toBe(true);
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
		expect(isDirectCardCheckoutRefusal("market_closed")).toBe(false);
		expect(isDirectCardCheckoutRefusal(undefined)).toBe(false);
	});
});
