// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The token mappings for the two payment frames (lib/billing/checkout-theme.ts).
//
// PADDLE: every value must satisfy Paddle's own request patterns for PATCH /checkout-styles
// (developer.paddle.com/api-reference/checkout-styles/update-checkout-style) — an invalid value fails
// the WHOLE request with bad_request and nothing is saved, so a typo here would surface only when the
// founder runs the apply. The patterns below are transcribed from that page.
//
// STRIPE: colorPrimary/colorBackground/colorText/colorDanger take neither rgba() nor var()
// (docs.stripe.com/elements/appearance-api), and the design system has no hue.

import { describe, expect, it } from "vitest";
import { RAMP } from "@repo/brand/ramp-srgb";
import {
	frameTokens,
	over,
	PADDLE_CHECKOUT_STYLE,
	PADDLE_INLINE_FRAME_STYLE,
	stripeTokenAppearance,
} from "@/lib/billing/checkout-theme";
import { styleLeaves } from "../../../scripts/paddle-checkout-style";

const HEX_REQUEST = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
const RADIUS = /^([0-9]|[1-3][0-9]|4[0-5])px$/;
const BUTTON_BORDER = /^(0|([0-9]|10)px)$/;
const BUTTON_FONT = /^(1[2-9]|2[0-9]|30)px$/;
const HEIGHT = /^([3-5][0-9]|60)px$/;
const INPUT_BORDER = /^([1-9]|10)px$/;
const TEXT_FONT = /^(1[2-9]|2[0-6])px$/;
const BUTTON_WIDTH = /^([7-9][0-9]|100)%$/;
const FONTS = [
	"Lato, Helvetica Neue, HelveticaNeue, Helvetica, Arial, sans-serif",
	"Arial, Helvetica Neue, HelveticaNeue, Helvetica, sans-serif",
	"Helvetica Neue, HelveticaNeue, Helvetica, Arial, sans-serif",
	"Verdana, Helvetica Neue, HelveticaNeue, Helvetica, Arial, sans-serif",
	"Lucida Grande, Lucida Sans Unicode, Helvetica Neue, HelveticaNeue, Helvetica, Arial, sans-serif",
	"Georgia, serif",
	"Times New Roman, TimesNewRoman, Times, serif",
];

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

describe("PADDLE_CHECKOUT_STYLE", () => {
	const leaves = styleLeaves(PADDLE_CHECKOUT_STYLE);
	const shared = PADDLE_CHECKOUT_STYLE.shared;

	it("uses one of Paddle's fixed font stacks", () => {
		expect(FONTS).toContain(shared.globals.font_family);
	});

	it("matches Paddle's request pattern for every size", () => {
		for (const b of [shared.buttons.primary, shared.buttons.secondary]) {
			expect(b.border_radius).toMatch(RADIUS);
			expect(b.border_width).toMatch(BUTTON_BORDER);
			expect(b.font_size).toMatch(BUTTON_FONT);
			expect(b.height).toMatch(HEIGHT);
		}
		expect(shared.buttons.width).toMatch(BUTTON_WIDTH);
		expect(shared.inputs.border_radius).toMatch(RADIUS);
		expect(shared.inputs.border_width).toMatch(INPUT_BORDER);
		expect(shared.inputs.font_size).toMatch(TEXT_FONT);
		expect(shared.inputs.height).toMatch(HEIGHT);
		expect(shared.inputs.checkbox.border_radius).toMatch(RADIUS);
		expect(shared.labels.font_size).toMatch(TEXT_FONT);
		expect(["normal", "bold"]).toContain(shared.labels.font_weight);
		expect(["left", "top-left"]).toContain(shared.labels.position);
		expect(shared.links.font_size).toMatch(BUTTON_FONT);
		expect(shared.notifications.container.border_radius).toMatch(RADIUS);
		expect(shared.notifications.text.font_size).toMatch(TEXT_FONT);
	});

	it("gives every colour, in both modes, as a 3- or 6-digit neutral hex", () => {
		const colours = leaves.filter((l) => l.path.startsWith("modes."));
		expect(colours.length).toBeGreaterThan(40);
		for (const leaf of colours) {
			expect(leaf.value, leaf.path).toMatch(HEX_REQUEST);
			expect(neutral(String(leaf.value)), leaf.path).toBe(true);
		}
	});

	it("keeps the primary button legible in both modes (ink on its foreground)", () => {
		for (const mode of [PADDLE_CHECKOUT_STYLE.modes.light, PADDLE_CHECKOUT_STYLE.modes.dark]) {
			expect(mode.buttons.primary.background_color).not.toBe(mode.buttons.primary.color);
		}
		expect(PADDLE_CHECKOUT_STYLE.modes.light.buttons.primary.background_color).toBe(RAMP.gray950);
		expect(PADDLE_CHECKOUT_STYLE.modes.dark.buttons.primary.background_color).toBe(RAMP.gray50);
	});

	it("keeps the inline frame at or above Paddle's 286px minimum with container padding off", () => {
		expect(shared.globals.use_container_padding).toBe(false);
		expect(PADDLE_INLINE_FRAME_STYLE).toContain("min-width: 286px");
	});
});

describe("stripeTokenAppearance", () => {
	it.each([false, true])("uses literal neutral hex for the colours Stripe takes no var() in (dark=%s)", (dark) => {
		const v = stripeTokenAppearance(dark).variables ?? {};
		for (const key of ["colorPrimary", "colorBackground", "colorText", "colorDanger"] as const) {
			const value = v[key] ?? "";
			expect(value, key).toMatch(/^#[0-9a-f]{6}$/);
			expect(neutral(value), key).toBe(true);
		}
		expect(v.borderRadius).toBe("0px");
		expect(v.fontFamily).toMatch(/^Geist,/);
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
});
