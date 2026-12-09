"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { setInterfaceLanguage } from "@/app/server/actions/language";
import { LOCALES, type Locale, localeCookie } from "@/i18n/locales";

/** The switch's short codes — the form every bilingual Bulgarian site uses ("EN · BG"). */
const CODES: Readonly<Record<Locale, string>> = { en: "EN", bg: "BG" };

/**
 * The interface-language switch (English / Bulgarian).
 *
 * It saves the choice on the user's profile (`profiles.locale`) and mirrors it in `LOCALE_COOKIE` on
 * this browser, then re-renders the current route on the server, so the page swaps language in
 * place: no navigation and no `/bg/` URL. The saved profile value follows the user to another
 * browser (`AdoptProfileLocale`).
 *
 * It appears in ONE place: account settings. The console shows no language switch anywhere else —
 * not in the header, the sidebar, the account menu or the sign-in screens (ruling 2026-12-09).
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
		startTransition(async () => {
			// Best effort: the cookie already carries the choice for this browser, so a failed or
			// signed-out profile write changes nothing the visitor sees.
			await setInterfaceLanguage({ locale: next }).catch(() => undefined);
			router.refresh();
		});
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
