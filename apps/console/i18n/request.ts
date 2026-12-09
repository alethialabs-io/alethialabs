// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cookies, headers } from "next/headers";
import { getRequestConfig } from "next-intl/server";
import { LOCALE_COOKIE, resolveLocale } from "./locales";
import { MESSAGES } from "./messages";

/**
 * next-intl's per-request configuration, wired in by `createNextIntlPlugin` in `next.config.ts`.
 *
 * The console uses next-intl WITHOUT locale routing: URLs carry no `/bg/` prefix, and the language
 * is the visitor's stored choice (the `NEXT_LOCALE` cookie the language switch writes), else their
 * browser's `Accept-Language`, else English. That is the shape authenticated dashboards use —
 * a console URL names a resource, and a link shared between two colleagues must open the same page
 * for both, each in their own language. (The marketing site reads the same cookie.)
 *
 * The time zone is not pinned here: `@repo/format` owns date rendering and its own time-zone rules.
 */
export default getRequestConfig(async () => {
	const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
	const locale = resolveLocale(cookieStore.get(LOCALE_COOKIE)?.value, headerList.get("accept-language"));
	return { locale, messages: MESSAGES[locale] };
});
