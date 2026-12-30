// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alethia design tokens (packages/brand/src/tokens.css) mapped onto Stripe's Payment Element, the
// one part of our checkout we do not render ourselves:
//
//   stripeTokenAppearance(dark)   Stripe Elements Appearance API (variables + rules), per theme.
//   STRIPE_TOKEN_FONTS            the `fonts` option that makes IBM Plex Sans available INSIDE Stripe's iframe.
//
// The Element sits across a cross-origin iframe boundary, so it can read neither a CSS custom property
// nor an `oklch()` colour: every value is a literal, taken from @repo/brand/ramp-srgb (the one
// transcription of the ramp to sRGB hex) and, where tokens.css composes a translucent colour over a
// surface, composited here by `over()` so the hex is the colour the console actually paints.

import type { Appearance, CssFontSource } from "@stripe/stripe-js";
import { RAMP, RAMP_THEME } from "@repo/brand/ramp-srgb";

// ── Composition ──────────────────────────────────────────────────────────────────────────────────

/** A 2-digit sRGB hex channel, clamped to 0–255. */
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

/** The token values the Element needs, per theme — the `:root` / `.dark` blocks of tokens.css. */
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
				destructive: RAMP.gray1000,
			};
}

// ── Stripe ───────────────────────────────────────────────────────────────────────────────────────

/**
 * IBM Plex Sans, the console's interface face (packages/brand/src/console-fonts.ts), as Stripe's
 * iframe can load it. The iframe is Stripe's origin, so it cannot read our self-hosted file; Google
 * Fonts serves the same family under the same name.
 */
export const STRIPE_TOKEN_FONTS: CssFontSource[] = [
	{ cssSrc: "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&display=swap" },
];

/** The font stack the Element uses — IBM Plex Sans, then the console's own fallbacks. */
const SANS = '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif';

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
			".Block": { borderRadius: "0px", border: `1px solid ${c.border}`, boxShadow: "none" },
			".CheckboxInput": { borderRadius: "0px", border: `1px solid ${c.inputBorder}` },
			".CheckboxInput--checked": { backgroundColor: c.ink, borderColor: c.ink },
		},
	};
}
