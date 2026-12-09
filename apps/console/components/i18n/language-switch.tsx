"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { LOCALES, type Locale, localeCookie } from "@/i18n/locales";

/** The switch's short codes — the form every bilingual Bulgarian site uses ("EN · BG"). */
const CODES: Readonly<Record<Locale, string>> = { en: "EN", bg: "BG" };

/**
 * The interface-language switch (English / Bulgarian).
 *
 * It writes the visitor's choice to the `NEXT_LOCALE` cookie and re-renders the current route on the
 * server, so the page swaps language in place: no navigation, no `/bg/` URL, and whatever was typed
 * into a client form stays where it is. The marketing site reads and writes the same cookie, so the
 * choice follows the buyer between the site and the console.
 *
 * It sits on every screen of the purchase path: the sign-in and sign-up shell, the checkout, and the
 * account menu inside the console.
 */
export function LanguageSwitch({ className }: { className?: string }) {
	const locale = useLocale();
	const t = useTranslations("common.language");
	const router = useRouter();
	const [, startTransition] = useTransition();

	/** Stores the choice and re-renders the route in it. */
	const choose = (next: Locale) => {
		if (next === locale) return;
		document.cookie = localeCookie(next, window.location.protocol === "https:");
		startTransition(() => router.refresh());
	};

	return (
		<SegmentedControl
			label={t("label")}
			mono
			className={className}
			value={locale}
			onChange={choose}
			options={LOCALES.map((value) => ({ value, label: CODES[value] }))}
		/>
	);
}
