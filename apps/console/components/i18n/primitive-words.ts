// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of shared `@repo/ui` primitives, and the `@repo/format` language, for the interface
// language. `@repo/ui` takes no next-intl dependency: each primitive has optional word props with
// English defaults, and a console screen spreads these into it. English output is the primitive's own
// default text, byte for byte.

import type { DateLocale } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { dateLocaleFor } from "@/i18n/locales";

/** `CountrySelect`'s words and its names' language, for `<CountrySelect {...useCountrySelectWords()} />`. */
export function useCountrySelectWords(): {
	locale: string | undefined;
	placeholder: string;
	searchLabel: string;
	searchPlaceholder: string;
	emptyText: string;
} {
	const t = useTranslations("common.countrySelect");
	const locale = useLocale();
	return {
		// The country names come from the runtime's CLDR data in this language (Intl.DisplayNames);
		// English keeps the select's own English list, exactly as before.
		locale: locale === "en" ? undefined : locale,
		placeholder: t("placeholder"),
		searchLabel: t("search"),
		searchPlaceholder: t("searchPlaceholder"),
		emptyText: t("empty"),
	};
}

/** `WizardRestoredNotice`'s words, for `<WizardRestoredNotice {...useWizardRestoredWords()} />`. */
export function useWizardRestoredWords(): { restoredLabel: string; startOverLabel: string } {
	const t = useTranslations("common.wizard");
	return { restoredLabel: t("restored"), startOverLabel: t("startOver") };
}

/**
 * The `@repo/format` language for the interface language — what `formatDate` and `formatMoney` take
 * as their last argument, so a Bulgarian screen reads `18,00 €` and `16.12.2026 г.`.
 */
export function useFormatLocale(): DateLocale {
	return dateLocaleFor(useLocale());
}
