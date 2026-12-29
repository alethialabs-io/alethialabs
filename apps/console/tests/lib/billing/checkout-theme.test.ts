// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The token mapping for Stripe's Payment Element (lib/billing/checkout-theme.ts).
//
// colorPrimary/colorBackground/colorText/colorDanger take neither rgba() nor var()
// (docs.stripe.com/elements/appearance-api), and the design system has no hue — so every one of them
// must be a literal neutral hex, and each must be the token tokens.css paints in the same place.

import { describe, expect, it } from "vitest";
import { RAMP, RAMP_THEME } from "@repo/brand/ramp-srgb";
import { frameTokens, over, STRIPE_TOKEN_FONTS, stripeTokenAppearance } from "@/lib/billing/checkout-theme";

/** Whether a `#rrggbb` is a neutral (r = g = b) — the ramp has no chroma. */
function neutral(hex: string): boolean {
	return hex.slice(1, 3) === hex.slice(3, 5) && hex.slice(3, 5) === hex.slice(5, 7);
}

describe("over", () => {
	it("composites a translucent neutral in sRGB", () => {
		expect(over(RAMP.gray0, 0, RAMP.gray1000)).toBe(RAMP.gray1000);
		expect(over(RAMP.gray0, 1, RAMP.gray1000)).toBe("#ffffff");
		// The dark --input border: white at 0.15 over gray-1000 (14) → 14 + 0.15·241 = 50.15.
		expect(over(RAMP.gray0, 0.15, RAMP.gray1000)).toBe("#323232");
	});
});

describe("stripeTokenAppearance", () => {
	it.each([false, true])("uses literal neutral hex for the colours Stripe takes no var() in (dark=%s)", (dark) => {
		const v = stripeTokenAppearance(dark).variables ?? {};
		for (const key of ["colorPrimary", "colorBackground", "colorText", "colorDanger"] as const) {
			const value = v[key] ?? "";
			expect(value).toMatch(/^#[0-9a-f]{6}$/);
			expect(neutral(value)).toBe(true);
		}
		expect(v.borderRadius).toBe("0px");
		expect(v.fontFamily).toMatch(/^"IBM Plex Sans",/);
	});

	it.each([
		["light", false],
		["dark", true],
	] as const)("paints the %s theme's surface, text and ink from the ramp", (theme, dark) => {
		const v = stripeTokenAppearance(dark).variables ?? {};
		expect(v.colorBackground).toBe(RAMP_THEME[theme].surface);
		expect(v.colorText).toBe(RAMP_THEME[theme].textPrimary);
		expect(v.colorTextSecondary).toBe(RAMP_THEME[theme].textSecondary);
		expect(v.colorTextPlaceholder).toBe(RAMP_THEME[theme].textTertiary);
		expect(v.colorPrimary).toBe(RAMP_THEME[theme].ink);
	});

	it("follows the theme's surface and ink", () => {
		expect(stripeTokenAppearance(false).variables?.colorBackground).toBe(frameTokens(false).surface);
		expect(stripeTokenAppearance(true).variables?.colorBackground).toBe(frameTokens(true).surface);
		expect(stripeTokenAppearance(true).variables?.colorPrimary).toBe(RAMP.gray50);
	});

	it("draws focus and invalid as the console's halos", () => {
		const rules = stripeTokenAppearance(false).rules ?? {};
		expect(rules[".Input:focus"]?.boxShadow).toBe(`0 0 0 3px ${frameTokens(false).ringHalo}`);
		expect(rules[".Input--invalid"]?.boxShadow).toBe(`0 0 0 3px ${frameTokens(false).ringInvalid}`);
	});

	it("takes the dark input border and fill as tokens.css composites them over the surface", () => {
		const input = stripeTokenAppearance(true).rules?.[".Input"];
		expect(input?.border).toBe(`1px solid ${over(RAMP.gray0, 0.15, RAMP_THEME.dark.surface)}`);
		expect(input?.backgroundColor).toBe(over(RAMP.gray0, 0.045, RAMP_THEME.dark.surface));
	});

	it("loads IBM Plex Sans into Stripe's iframe", () => {
		expect(STRIPE_TOKEN_FONTS).toEqual([{ cssSrc: expect.stringContaining("family=IBM+Plex+Sans") }]);
	});
});
