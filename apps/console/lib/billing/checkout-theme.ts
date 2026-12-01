// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alethia design tokens (packages/brand/src/tokens.css) mapped onto the two payment frames we do
// not render ourselves — the CHECKOUT_UI prototype (lib/billing/checkout-ui.ts):
//
//   stripeTokenAppearance(dark)   Stripe Elements Appearance API (variables + rules), per theme.
//   STRIPE_TOKEN_FONTS            the `fonts` option that makes Geist available INSIDE Stripe's iframe.
//   PADDLE_CHECKOUT_STYLE         the body of `PATCH /checkout-styles` (Paddle's account-wide inline
//                                 checkout style), applied by scripts/paddle-checkout-style.ts.
//   PADDLE_INLINE_FRAME_STYLE     Paddle.js `settings.frameStyle` for the iframe element itself.
//
// Both frames sit across a cross-origin iframe boundary, so neither can read a CSS custom property or
// an `oklch()` colour: every value is a literal, taken from @repo/brand/ramp-srgb (the one
// transcription of the ramp to sRGB hex) and, where tokens.css composes a translucent colour over a
// surface, composited here by `over()` so the hex is the colour the console actually paints.
//
// What each side CANNOT take is the reason some tokens are approximated. In short: Paddle's
// font is one of SEVEN fixed stacks (no Geist), its colours must be 3- or 6-digit hex, and it has no
// rule for the frame's own background; Stripe takes Geist and arbitrary rules but only on public
// class names.

import type { Appearance, CssFontSource } from "@stripe/stripe-js";
import { RAMP, RAMP_THEME } from "@repo/brand/ramp-srgb";

// ── Composition ──────────────────────────────────────────────────────────────────────────────────

/** A 6-digit sRGB hex channel pair. */
function channel(v: number): string {
	return Math.round(Math.min(255, Math.max(0, v)))
		.toString(16)
		.padStart(2, "0");
}

/** The grey level (0–255) of a `#rrggbb` neutral from the ramp (chroma 0, so r = g = b). */
function level(hex: string): number {
	return Number.parseInt(hex.slice(1, 3), 16);
}

/**
 * `top` at `alpha` painted over `base`, as a browser composites it in sRGB — how tokens.css's
 * `oklch(1 0 0 / 0.15)` input border resolves over the dark surface. Neutrals only, which is all the
 * ramp holds.
 */
export function over(top: string, alpha: number, base: string): string {
	const v = level(base) + alpha * (level(top) - level(base));
	const c = channel(v);
	return `#${c}${c}${c}`;
}

/** The token values each frame needs, per theme — the `:root` / `.dark` blocks of tokens.css. */
export function frameTokens(dark: boolean) {
	const t = RAMP_THEME[dark ? "dark" : "light"];
	return dark
		? {
				...t,
				// --input-fill: oklch(1 0 0 / 0.045) over the surface.
				inputFill: over(RAMP.gray0, 0.045, t.surface),
				// --input: oklch(1 0 0 / 0.15) over the surface.
				inputBorder: over(RAMP.gray0, 0.15, t.surface),
				// --ring: gray-400; the focus halo is ring/50 (Input's `focus-visible:ring-ring/50`).
				ring: RAMP.gray400,
				ringHalo: over(RAMP.gray400, 0.5, t.surface),
				// --ring-invalid: oklch(1 0 0 / 0.40) over the surface.
				ringInvalid: over(RAMP.gray0, 0.4, t.surface),
				// --ink-hover: gray-200.
				inkHover: RAMP.gray200,
				// --destructive = --signal-critical = gray-50 (grayscale: errors read by shape and words).
				destructive: RAMP.gray50,
			}
		: {
				...t,
				// --input-fill: transparent ⇒ the surface shows through.
				inputFill: t.surface,
				inputBorder: RAMP.gray200,
				ring: RAMP.gray950,
				ringHalo: over(RAMP.gray950, 0.5, t.surface),
				// --ring-invalid: oklch(0 0 0 / 0.20) over the surface.
				ringInvalid: over(RAMP.black, 0.2, t.surface),
				inkHover: RAMP.gray900,
				destructive: RAMP.gray1000,
			};
}

// ── Stripe ───────────────────────────────────────────────────────────────────────────────────────

/** Geist, the console's interface face (packages/brand/src/fonts.ts), as Stripe's iframe can load it. */
export const STRIPE_TOKEN_FONTS: CssFontSource[] = [
	{ cssSrc: "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&display=swap" },
];

/** The font stack the frames use — Geist, then the console's own fallbacks. */
const SANS = "Geist, ui-sans-serif, system-ui, sans-serif";

/**
 * The Stripe Elements appearance derived from the tokens. Squared corners (`rounded-none` on Input
 * and Button), 13px labels (`text-ui-md`), 11px errors (`text-ui-xs`), the Input's 3px ring/50 halo
 * on focus, the `--ring-invalid` halo on an invalid field, and the grayscale `--destructive` — the
 * design system has no red, so an error is said, not coloured.
 *
 * Every colour is a literal hex: `colorPrimary`, `colorBackground`, `colorText`, `colorDanger` take
 * neither `rgba()` nor `var()` (docs.stripe.com/elements/appearance-api).
 */
export function stripeTokenAppearance(dark: boolean): Appearance {
	const c = frameTokens(dark);
	const focus = `0 0 0 3px ${c.ringHalo}`;
	return {
		theme: "flat",
		labels: "above",
		variables: {
			colorPrimary: c.ink,
			colorBackground: c.surface,
			colorText: c.textPrimary,
			colorTextSecondary: c.textSecondary,
			colorTextPlaceholder: c.textTertiary,
			colorDanger: c.destructive,
			colorSuccess: c.textPrimary,
			colorWarning: c.textPrimary,
			iconColor: c.textSecondary,
			iconCardErrorColor: c.destructive,
			fontFamily: SANS,
			fontSizeBase: "14px",
			fontWeightNormal: "400",
			fontWeightMedium: "500",
			fontLineHeight: "20px",
			spacingUnit: "4px",
			borderRadius: "0px",
			focusBoxShadow: focus,
			focusOutline: "none",
		},
		rules: {
			".Input": {
				backgroundColor: c.inputFill,
				border: `1px solid ${c.inputBorder}`,
				boxShadow: "none",
				padding: "8px 12px",
			},
			".Input:focus": { border: `1px solid ${c.ring}`, boxShadow: focus },
			".Input--invalid": { border: `1px solid ${c.destructive}`, boxShadow: `0 0 0 3px ${c.ringInvalid}` },
			".Input::placeholder": { color: c.textTertiary },
			".Label": { fontSize: "13px", fontWeight: "500", color: c.textPrimary },
			".Error": { fontSize: "11px", color: c.destructive },
			".Tab": {
				backgroundColor: c.surface,
				border: `1px solid ${c.inputBorder}`,
				borderRadius: "0px",
				boxShadow: "none",
			},
			".Tab:hover": { backgroundColor: c.surfaceMuted },
			".Tab--selected": { border: `1px solid ${c.ink}`, boxShadow: "none" },
			".Tab:focus": { boxShadow: focus },
			".Block": { borderRadius: "0px", border: `1px solid ${c.border}`, boxShadow: "none" },
			".CheckboxInput": { borderRadius: "0px", border: `1px solid ${c.inputBorder}` },
			".CheckboxInput--checked": { backgroundColor: c.ink, borderColor: c.ink },
		},
	};
}

// ── Paddle ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Paddle's font choices are a FIXED enum (developer.paddle.com/api-reference/checkout-styles/
 * update-checkout-style, `shared.globals.font_family`): Lato (default), Arial, Helvetica Neue,
 * Verdana, Lucida Grande, Georgia, Times New Roman. Geist is not one. Helvetica Neue is the nearest
 * neo-grotesque to Geist in that list.
 */
export const PADDLE_FONT_FAMILY = "Helvetica Neue, HelveticaNeue, Helvetica, Arial, sans-serif";

/** One mode's colours in Paddle's checkout-style shape. All `#rrggbb`. */
function paddleMode(dark: boolean) {
	const c = frameTokens(dark);
	return {
		buttons: {
			payment_method: { border_color: c.inputBorder },
			primary: {
				background_color: c.ink,
				background_color_hover: c.inkHover,
				border_color: c.ink,
				border_color_hover: c.inkHover,
				color: c.inkForeground,
				color_hover: c.inkForeground,
			},
			secondary: {
				background_color: c.surface,
				background_color_hover: c.surfaceMuted,
				border_color: c.inputBorder,
				border_color_hover: c.borderStrong,
				color: c.textPrimary,
				color_hover: c.textPrimary,
			},
		},
		globals: {
			focus_border_color_active: c.ring,
			focus_box_shadow_color_active: c.ringHalo,
		},
		inputs: {
			background_color: c.inputFill,
			border_color: c.inputBorder,
			color: c.textPrimary,
			checkbox: { background_color: c.ink },
			text: { placeholder_color: c.textTertiary },
		},
		labels: { color: c.textPrimary },
		links: { color: c.textPrimary, color_hover: c.textSecondary },
		notifications: {
			container: { background_color: c.surfaceMuted, border_color: c.border },
		},
	};
}

/**
 * The body of Paddle's `PATCH /checkout-styles` — ONE account-wide style per Paddle account (sandbox
 * and live are separate accounts), the same object as the dashboard's Checkout › Checkout settings ›
 * Styling tab. It is not per checkout: Paddle.js chooses only `settings.theme` (light | dark) per open.
 *
 * Sizes follow the console: 36px controls (`h-9`), 14px input and button text, 13px labels, squared
 * corners. `use_container_padding: false` lets the frame fill our column, which lowers Paddle's
 * minimum frame width from 312px to 286px (Paddle.Checkout.open, `frameStyle`).
 */
export const PADDLE_CHECKOUT_STYLE = {
	shared: {
		globals: { font_family: PADDLE_FONT_FAMILY, use_container_padding: false },
		buttons: {
			focus_enabled: true,
			width: "100%",
			primary: { border_radius: "0px", border_width: "0", font_size: "14px", height: "36px" },
			secondary: { border_radius: "0px", border_width: "1px", font_size: "14px", height: "36px" },
		},
		inputs: {
			border_radius: "0px",
			border_width: "1px",
			box_shadow: false,
			font_size: "14px",
			height: "36px",
			checkbox: { border_radius: "0px" },
		},
		labels: { font_size: "13px", font_weight: "normal", position: "top-left", visible: true },
		links: { font_size: "13px" },
		notifications: { container: { border_radius: "0px" }, text: { font_size: "13px" } },
	},
	modes: { light: paddleMode(false), dark: paddleMode(true) },
} as const;

/**
 * Paddle.js `settings.frameStyle` for the inline iframe: full width of our column, transparent so the
 * sheet's surface shows behind it, no border of its own. 286px is Paddle's minimum with container
 * padding off (developer.paddle.com/paddlejs/methods/paddle-checkout-open).
 */
export const PADDLE_INLINE_FRAME_STYLE =
	"width: 100%; min-width: 286px; background-color: transparent; border: none;";
