"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The draft status decides in English (`copy.ts`): its functions compare, de-duplicate and test the
// English sentences of the catalogue. This says one of those sentences in the interface language, at
// the moment it is rendered, by the key the English sentence is stored under.

import { useLocale } from "next-intl";
import { useCallback } from "react";
import type { Locale } from "@/i18n/locales";
import BG_AGENT from "@/i18n/messages/bg/agent.json";
import EN_AGENT from "@/i18n/messages/en/agent.json";

type DraftCatalogue = typeof EN_AGENT.drafts;

/** The draft sentences of each language. Bulgarian has English's shape; the parity test proves it. */
const DRAFTS: Readonly<Record<Locale, DraftCatalogue>> = { en: EN_AGENT.drafts, bg: BG_AGENT.drafts };

/** Every static sentence of a catalogue `copy.ts` returns, by `copy.<key>` / `reasons.<code>` / its own key. */
function sentences(drafts: DraftCatalogue): Map<string, string> {
	return new Map([
		...Object.entries(drafts.copy).map(([key, text]): [string, string] => [`copy.${key}`, text]),
		...Object.entries(drafts.reasons).map(([key, text]): [string, string] => [`reasons.${key}`, text]),
		["heldOtherOrgUnnamed", drafts.heldOtherOrgUnnamed],
		["newConversation", drafts.newConversation],
	]);
}

/** Each English sentence's key. Two keys may share a sentence; they share its translation too. */
const ENGLISH_KEY: ReadonlyMap<string, string> = new Map(
	[...sentences(EN_AGENT.drafts)].map(([key, text]): [string, string] => [text, key]),
);

/** Each language's sentences by key, built once. */
const LOCALISED: Readonly<Record<Locale, ReadonlyMap<string, string>>> = {
	en: sentences(DRAFTS.en),
	bg: sentences(DRAFTS.bg),
};

/**
 * A function that says an English sentence of `copy.ts` in the interface language. A sentence the
 * catalogue does not hold (a composed one) is returned as it is.
 */
export function useDraftText(): (english: string) => string {
	const locale = useLocale();
	return useCallback(
		(english: string) => {
			const key = ENGLISH_KEY.get(english);
			return (key === undefined ? undefined : LOCALISED[locale].get(key)) ?? english;
		},
		[locale],
	);
}
