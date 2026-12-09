// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { DateLocale } from "@repo/format";

/**
 * The console's interface languages.
 *
 * English is the source language: every message is written in English first and `messages/en/`
 * is the catalogue the types are derived from. Bulgarian is there because a buyer in Bulgaria
 * must be able to complete the whole purchase path in Bulgarian — the e-shop declaration to the
 * НАП (Наредба Н-18, Приложение 33, field 7.3.4) states that a Bulgarian interface exists.
 *
 * A closed union on purpose, like `DateLocale` in `@repo/format`: a language is added by adding
 * its catalogue, never by passing a string through.
 */
export const LOCALES = ["en", "bg"] as const;

export type Locale = (typeof LOCALES)[number];

const DEFAULT_LOCALE: Locale = "en";

/**
 * The cookie that remembers the visitor's choice. `NEXT_LOCALE` is next-intl's own default name,
 * and it is the SAME cookie the marketing site writes: both apps are served from one origin
 * (`marketing-zones.json`), so a buyer who picks Bulgarian on the pricing page arrives at sign-up
 * already in Bulgarian, and a choice made in the console carries back to the site.
 */
export const LOCALE_COOKIE = "NEXT_LOCALE";

/** One year, in seconds — the choice is a preference, not a session. */
const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * The `document.cookie` string that stores a language choice: the whole origin (`path=/`, so the
 * marketing routes see it too), a year, `SameSite=Lax`, and `Secure` on https. Not HttpOnly by
 * nature — the browser sets it — and it carries nothing but the two-letter code.
 */
export function localeCookie(locale: Locale, secure: boolean): string {
	return `${LOCALE_COOKIE}=${locale}; path=/; max-age=${LOCALE_COOKIE_MAX_AGE}; samesite=lax${secure ? "; secure" : ""}`;
}

/** Narrows an untrusted value (a cookie, a header) to a supported locale. */
export function isLocale(value: unknown): value is Locale {
	return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/**
 * The language for a request: an explicit choice (the cookie) wins; with none, the first
 * supported language in `Accept-Language`, by its stated order of preference; else English.
 *
 * Only the primary subtag is read (`bg-BG` → `bg`), and a `q=0` entry is a refusal, not a
 * preference.
 */
export function resolveLocale(cookieValue: string | undefined, acceptLanguage: string | null): Locale {
	if (isLocale(cookieValue)) return cookieValue;
	if (!acceptLanguage) return DEFAULT_LOCALE;
	const ranked = acceptLanguage
		.split(",")
		.map((part, index) => {
			const [tag = "", ...params] = part.trim().split(";");
			const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
			const weight = q === undefined ? 1 : Number.parseFloat(q.slice(2));
			return { lang: tag.toLowerCase().split("-")[0], weight: Number.isFinite(weight) ? weight : 0, index };
		})
		.filter((entry) => entry.weight > 0)
		.sort((a, b) => b.weight - a.weight || a.index - b.index);
	for (const entry of ranked) {
		if (isLocale(entry.lang)) return entry.lang;
	}
	return DEFAULT_LOCALE;
}

/** The `@repo/format` date language for an interface language. */
export function dateLocaleFor(locale: Locale): DateLocale {
	return locale === "bg" ? "bg-BG" : "en-GB";
}

/**
 * The locale handed to Stripe.js (Elements and the Payment Element), so the card form, its
 * validation messages and 3-D Secure prompts are in the same language as the page around them.
 */
export function stripeLocaleFor(locale: Locale): "en" | "bg" {
	return locale;
}
