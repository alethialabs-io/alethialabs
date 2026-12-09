"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The language the date controls (Calendar, DateRangeFilter) render in: month and weekday names,
// the first day of the week, and the grammar of a range label ("27 май, 23:00 – 26 юни, 00:00"
// rather than "May 27, 11pm – Jun 26").
//
// A context rather than a prop on every control, because the controls sit deep inside list toolbars
// and filter bars that a page composes from several layers: an app sets the language ONCE, at its
// root, and every date control under it follows. With no provider the controls render exactly as
// they did before this existed (date-fns' and react-day-picker's default, US English).

import type { Locale } from "date-fns";
import { bg } from "date-fns/locale/bg";
import { createContext, type ReactNode, useContext } from "react";

/** The date languages the controls know, named the way `@repo/format`'s `DateLocale` names them. */
export type UiDateLocale = "en-GB" | "bg-BG";

/**
 * The date-fns locale for each language. English is `undefined` on purpose: the English controls
 * keep today's rendering (US month-first labels, weeks from Sunday) rather than changing for every
 * English reader as a side effect of adding Bulgarian.
 */
const DATE_FNS_LOCALES: Readonly<Record<UiDateLocale, Locale | undefined>> = {
	"en-GB": undefined,
	"bg-BG": bg,
};

const DateLocaleContext = createContext<Locale | undefined>(undefined);

/** Sets the language of every date control below it. */
export function DateLocaleProvider({ locale, children }: { locale: UiDateLocale; children: ReactNode }) {
	return <DateLocaleContext.Provider value={DATE_FNS_LOCALES[locale]}>{children}</DateLocaleContext.Provider>;
}

/** The date-fns locale the nearest `DateLocaleProvider` set, or `undefined` for the default English. */
export function useDateLocale(): Locale | undefined {
	return useContext(DateLocaleContext);
}
