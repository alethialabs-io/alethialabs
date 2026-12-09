// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import labels from "react-phone-number-input/locale/en.json";

/**
 * Country reference data, derived once from react-phone-number-input's English
 * locale labels. This module is **data only** (no React, no flag components), so
 * it is safe to import from the shared zod schema and the server action as well
 * as client components. Flags are imported separately inside the client UI.
 */

export interface CountryOption {
	/** ISO 3166-1 alpha-2 code, e.g. "BG". */
	code: string;
	/** English display name, e.g. "Bulgaria". */
	name: string;
}

/** Locale keys that are not real countries and must be excluded. */
const NON_COUNTRY_KEYS = new Set(["ZZ", "ext", "country", "phone"]);

/** All selectable countries, sorted by display name. */
export const COUNTRY_OPTIONS: CountryOption[] = Object.entries(
	labels as Record<string, string>,
)
	.filter(([code]) => /^[A-Z]{2}$/.test(code) && !NON_COUNTRY_KEYS.has(code))
	.map(([code, name]) => ({ code, name }))
	.sort((a, b) => a.name.localeCompare(b.name));

const NAME_BY_CODE = new Map(COUNTRY_OPTIONS.map((c) => [c.code, c.name]));

/** Resolves an ISO-2 code to its English name, falling back to the code itself. */
export function countryName(code: string | undefined | null): string {
	if (!code) return "";
	return NAME_BY_CODE.get(code) ?? code;
}

/** Per-language option lists, built once: `Intl.DisplayNames` and the sort are not free. */
const OPTIONS_BY_LOCALE = new Map<string, CountryOption[]>();

/**
 * The selectable countries with their names in `locale` (a BCP 47 tag such as "bg"), sorted for that
 * language. The SET is always {@link COUNTRY_OPTIONS}' — only the words and their order change — and
 * the names come from the runtime's own CLDR data through `Intl.DisplayNames`, not from a hand list.
 * A code the runtime cannot name keeps its English name. Without a locale (or with an English one)
 * this IS `COUNTRY_OPTIONS`, so English output is unchanged.
 */
export function countryOptions(locale?: string): CountryOption[] {
	if (!locale || locale === "en" || locale.startsWith("en-")) return COUNTRY_OPTIONS;
	const cached = OPTIONS_BY_LOCALE.get(locale);
	if (cached) return cached;
	const names = displayNames(locale);
	const options = COUNTRY_OPTIONS.map((c) => ({ code: c.code, name: names?.of(c.code) ?? c.name })).sort((a, b) =>
		a.name.localeCompare(b.name, locale),
	);
	OPTIONS_BY_LOCALE.set(locale, options);
	return options;
}

/**
 * Resolves an ISO-2 code to its name in `locale`, falling back to the English name and then to the
 * code itself. Without a locale it is {@link countryName}.
 */
export function localizedCountryName(code: string | undefined | null, locale?: string): string {
	if (!code) return "";
	if (!locale) return countryName(code);
	return countryOptions(locale).find((c) => c.code === code)?.name ?? countryName(code);
}

/** A region-name reader for `locale`, or null when the runtime has none for it. */
function displayNames(locale: string): Intl.DisplayNames | null {
	try {
		return new Intl.DisplayNames([locale], { type: "region", fallback: "none" });
	} catch {
		return null;
	}
}
