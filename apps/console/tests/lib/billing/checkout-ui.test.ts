// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// CHECKOUT_UI (lib/billing/checkout-ui.ts): unset means today's surfaces on both rails; each token moves
// only its own rail; an unknown token falls back to the shipped surface instead of refusing.

import { describe, expect, it } from "vitest";
import { checkoutUi, DEFAULT_CHECKOUT_UI, parseCheckoutUi } from "@/lib/billing/checkout-ui";

describe("parseCheckoutUi", () => {
	it("is today's overlay and split card when unset or blank", () => {
		expect(parseCheckoutUi(undefined)).toEqual({ paddle: "overlay", stripe: "split-card" });
		expect(parseCheckoutUi("")).toEqual(DEFAULT_CHECKOUT_UI);
		expect(parseCheckoutUi(" , ")).toEqual(DEFAULT_CHECKOUT_UI);
	});

	it("moves only the rail a token names", () => {
		expect(parseCheckoutUi("paddle-inline")).toEqual({ paddle: "inline", stripe: "split-card" });
		expect(parseCheckoutUi("stripe-elements")).toEqual({ paddle: "overlay", stripe: "payment-element" });
	});

	it("takes both, in any case and spacing, later tokens winning", () => {
		expect(parseCheckoutUi(" Paddle-Inline , STRIPE-ELEMENTS ")).toEqual({ paddle: "inline", stripe: "payment-element" });
		expect(parseCheckoutUi("paddle-inline,paddle-overlay")).toEqual(DEFAULT_CHECKOUT_UI);
		expect(parseCheckoutUi("stripe-elements,stripe-split-card").stripe).toBe("split-card");
	});

	it("ignores an unknown token rather than refusing", () => {
		expect(parseCheckoutUi("paddle-embedded,stripe-elements")).toEqual({ paddle: "overlay", stripe: "payment-element" });
	});

	it("does not share the default object with its callers", () => {
		parseCheckoutUi("paddle-inline").paddle = "inline";
		expect(DEFAULT_CHECKOUT_UI.paddle).toBe("overlay");
	});

	it("reads CHECKOUT_UI from the environment it is given", () => {
		expect(checkoutUi({ CHECKOUT_UI: "paddle-inline" }).paddle).toBe("inline");
		expect(checkoutUi({})).toEqual(DEFAULT_CHECKOUT_UI);
	});
});
