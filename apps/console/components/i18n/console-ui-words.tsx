"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { type UiWords, UiWordsProvider } from "@repo/ui/ui-words";

/**
 * The shared primitives' own words — a dialog's hidden "Close", a failed region's "Try again", a copy
 * button's name — in the interface language, for every screen below it. Mounted once, at the root
 * (`app/providers.tsx`), inside next-intl's provider. A screen that passes its own words still wins.
 */
export function ConsoleUiWords({ children }: { children: React.ReactNode }) {
	const t = useTranslations("shell.ui");
	const words = useMemo<UiWords>(
		() => ({
			close: t("close"),
			more: t("more"),
			tryAgain: t("tryAgain"),
			regionErrorTitle: t("regionErrorTitle"),
			regionErrorDescription: t("regionErrorDescription"),
			copy: t("copy"),
			copyFailed: t("copyFailed"),
			commandTitle: t("commandTitle"),
			commandDescription: t("commandDescription"),
			noMatches: t("noMatches"),
			searchPlaceholder: t("searchPlaceholder"),
			selected: t("selected"),
			filterAndSort: t("filterAndSort"),
			filterBy: t("filterBy"),
			groupBy: t("groupBy"),
			sortBy: t("sortBy"),
			learnMore: t("learnMore"),
			messages: t("messages"),
			messagesHint: t("messagesHint"),
			undo: t("undo"),
			retry: t("retry"),
			check: t("check"),
			view: t("view"),
			undoFailed: t("undoFailed"),
			referenceLabel: t("referenceLabel"),
			referenceHelp: t("referenceHelp"),
			saving: t("saving"),
			saved: t("saved"),
			dismiss: t("dismiss"),
		}),
		[t],
	);
	return <UiWordsProvider words={words}>{children}</UiWordsProvider>;
}
