// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { unstable_rethrow } from "next/navigation";
import { getLocale } from "next-intl/server";
import { isLocale, type Locale } from "@/i18n/locales";
import { localizeSentence, type SentenceKey, sentenceIn, type SentenceValues } from "@/i18n/sentences";
import { translateValidationMessage } from "@/i18n/validation-messages";

// The request half of i18n/sentences: the language the sentence leaves the server in.

/**
 * The interface language of the request being served (i18n/request.ts: the saved setting's cookie,
 * else `Accept-Language` on the purchase path, else English). English when there is no request to ask — a server action
 * invoked from a job or a test — because a refusal must never fail for want of a language.
 */
export async function requestLocale(): Promise<Locale> {
	try {
		const locale = await getLocale();
		return isLocale(locale) ? locale : "en";
	} catch (error) {
		unstable_rethrow(error);
		return "en";
	}
}

/**
 * `message` in the request's language when it is made of known server sentences, or is one of the
 * shared schemas' validation messages (`i18n/validation-messages.ts`); as it came otherwise.
 */
export async function localizeForRequest(message: string): Promise<string> {
	const locale = await requestLocale();
	const sentence = localizeSentence(message, locale);
	return sentence !== message ? sentence : translateValidationMessage(locale, message);
}

/** The server sentence `key` in the request's language, with its own values filled in. */
export async function sentenceForRequest(key: SentenceKey, values?: SentenceValues): Promise<string> {
	return sentenceIn(key, await requestLocale(), values);
}
