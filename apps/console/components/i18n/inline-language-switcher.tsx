"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { LanguageSwitch } from "@/components/i18n/language-switch";

/**
 * The language switch as one account-menu row, beside the theme row and shaped like it: a
 * "Language" label on the left, the EN / BG switch on the trailing edge. Plain buttons, not menu
 * items, so a choice switches the language without dismissing the menu.
 */
export function InlineLanguageSwitcher() {
	const t = useTranslations("common.language");
	return (
		<div className="flex items-center justify-between px-2 py-1.5">
			<span className="text-sm">{t("label")}</span>
			<LanguageSwitch />
		</div>
	);
}
