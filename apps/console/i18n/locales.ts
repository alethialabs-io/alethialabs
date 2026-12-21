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
 * The cookie that mirrors the language saved in account settings (`profiles.locale`) on this
 * browser, so a request can be rendered in it without a database read. Only two things write it:
 * the choice in account settings, and `AdoptProfileLocale` copying the saved setting into a browser
 * that has none. It is NOT next-intl's `NEXT_LOCALE`: that name was shared with the marketing site
 * and written by the language switches removed on 2026-12-09, so a value one of them left behind is
 * ignored rather than read as a saved setting.
 */
export const LOCALE_COOKIE = "alethia_locale";

/** One year, in seconds — the choice is a preference, not a session. */
const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * The `document.cookie` string that stores a language choice: the whole origin (`path=/`), a year, `SameSite=Lax`, and `Secure` on https. Not HttpOnly by
 * nature — the browser sets it — and it carries nothing but the two-letter code.
 */
export function localeCookie(locale: Locale, secure: boolean): string {
	return `${LOCALE_COOKIE}=${locale}; path=/; max-age=${LOCALE_COOKIE_MAX_AGE}; samesite=lax${secure ? "; secure" : ""}`;
}

/** Narrows an untrusted value (a cookie, a header) to a supported locale. */
export function isLocale(value: unknown): value is Locale {
	return LOCALES.some((locale) => locale === value);
}

/**
 * The ONLY console routes where the browser's `Accept-Language` may choose the language — the
 * purchase path, for a person who has saved no language in account settings. Bulgarian there is a
 * legal commitment: the НАП e-shop declaration (field 7.3.4) states that a Bulgarian buyer gets a
 * Bulgarian interface from 01.01.2027. Every other route is English unless the person saved
 * Bulgarian in account settings (founder ruling, 2026-12-09: English by default; Bulgarian only
 * once a surface is fully translated). Matched against the request path.
 */
const ACCEPT_LANGUAGE_ROUTES: readonly RegExp[] = [
	/^\/start(?:\/|$)/, // the public "Start free trial" hand-off into checkout
	/^\/checkout(?:\/|$)/, // the card payment's 3-D Secure return
	/^\/accept-terms(?:\/|$)/, // the Terms a buyer accepts before Checkout (/start sends a new account there)
	/^\/[^/]+\/~\/settings\/billing(?:\/|$)/, // plans, payment, invoices and фактури
];

/** True when `path` is on the purchase path, where `Accept-Language` may choose the language. */
function followsAcceptLanguage(path: string | null): boolean {
	return path !== null && ACCEPT_LANGUAGE_ROUTES.some((route) => route.test(path));
}

/**
 * The first supported language in an `Accept-Language` header, by its stated order of preference,
 * or null. Only the primary subtag is read (`bg-BG` → `bg`), and a `q=0` entry is a refusal.
 */
function preferredLocale(acceptLanguage: string): Locale | null {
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
	return null;
}

/**
 * The language for a request: the language saved in account settings (its cookie mirror) wins;
 * with none, `Accept-Language` decides only on {@link ACCEPT_LANGUAGE_ROUTES}; everywhere else,
 * English.
 */
export function resolveLocale(
	cookieValue: string | undefined,
	acceptLanguage: string | null,
	path: string | null,
): Locale {
	if (isLocale(cookieValue)) return cookieValue;
	if (!acceptLanguage || !followsAcceptLanguage(path)) return DEFAULT_LOCALE;
	return preferredLocale(acceptLanguage) ?? DEFAULT_LOCALE;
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
