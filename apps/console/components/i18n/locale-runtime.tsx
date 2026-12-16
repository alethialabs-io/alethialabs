"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useLocale } from "next-intl";
import { type ReactNode, useCallback, useEffect } from "react";
import { config } from "zod/v4/core";
import zodBulgarian from "zod/v4/locales/bg.js";
import zodEnglish from "zod/v4/locales/en.js";
import { DateLocaleProvider } from "@repo/ui/date-locale";
import { FormMessageTranslatorProvider } from "@repo/ui/form";
import { dateLocaleFor } from "@/i18n/locales";
import { translateValidationMessage } from "@/i18n/validation-messages";

/**
 * The parts of the interface language that are not catalogue messages, set once for the whole app:
 *
 * - Zod's own messages ("Too small: expected string to have >=3 characters") in the browser, so a
 *   form field's generic error is in the page's language. Through zod's core `config` — the same
 *   global `z.config` writes — because importing `z` put all of classic zod into the root layout's
 *   first load (#9475). Set in an effect, never during render:
 *   `z.config` is process-global, and on the server one process renders for every visitor at once,
 *   so a Bulgarian render must not change what an English request's server-side parse says. Forms
 *   validate in the browser, after the effect has run.
 * - the messages the shared schemas in `lib/validations/` spell out, translated for the screen by
 *   `FormMessage` (the API and the CLI keep the schemas' English);
 * - the date controls' language: month and weekday names, the first day of the week and the
 *   grammar of a range label in `Calendar` and `DateRangeFilter`.
 */
export function LocaleRuntime({ children }: { children: ReactNode }) {
	const locale = useLocale();

	useEffect(() => {
		config(locale === "bg" ? zodBulgarian() : zodEnglish());
	}, [locale]);

	const translate = useCallback((message: string) => translateValidationMessage(locale, message), [locale]);

	return (
		<DateLocaleProvider locale={dateLocaleFor(locale)}>
			<FormMessageTranslatorProvider translate={translate}>{children}</FormMessageTranslatorProvider>
		</DateLocaleProvider>
	);
}
