// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cookies, headers } from "next/headers";
import { getRequestConfig } from "next-intl/server";
import { ORG_PATH_HEADER } from "@/lib/authz/org-path";
import { LOCALE_COOKIE, resolveLocale } from "./locales";
import { MESSAGES } from "./messages";

/**
 * next-intl's per-request configuration, wired in by `createNextIntlPlugin` in `next.config.ts`.
 *
 * The console uses next-intl WITHOUT locale routing: URLs carry no `/bg/` prefix, and the language
 * is the one saved in account settings (mirrored in `LOCALE_COOKIE`), else — on the purchase path
 * only (`ACCEPT_LANGUAGE_ROUTES`) — the browser's `Accept-Language`, else English. A console URL
 * names a resource, and a link shared between two colleagues must open the same page for both,
 * each in their own language. The path comes from the header `proxy.ts` publishes on every request.
 *
 * The time zone is not pinned here: `@repo/format` owns date rendering and its own time-zone rules.
 */
export default getRequestConfig(async () => {
	const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
	const locale = resolveLocale(
		cookieStore.get(LOCALE_COOKIE)?.value,
		headerList.get("accept-language"),
		headerList.get(ORG_PATH_HEADER),
	);
	return { locale, messages: MESSAGES[locale] };
});
