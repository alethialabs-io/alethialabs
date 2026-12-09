"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useLocale } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { type Locale, localeCookie } from "@/i18n/locales";

/**
 * Brings the language stored on the signed-in user's profile into a browser that has not chosen
 * one: it writes `LOCALE_COOKIE`, and re-renders the route when the page was rendered in another
 * language (English, or `Accept-Language` on the purchase path). Rendered by the private layout only when the browser
 * has no cookie and the profile has a language (`profileLocaleToAdopt`), so it runs once per
 * browser and renders nothing.
 */
export function AdoptProfileLocale({ locale }: { locale: Locale }) {
	const current = useLocale();
	const router = useRouter();

	useEffect(() => {
		document.cookie = localeCookie(locale, window.location.protocol === "https:");
		if (locale !== current) router.refresh();
	}, [locale, current, router]);

	return null;
}
