"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The support forms' field messages, in the viewer's language.
//
// The case contract (`@repo/support/validations`) writes its field messages in English, and it is
// shared with the server and the admin app, so the words stay where they are. What reaches a field
// here is one of those exact sentences — from the resolver in the browser, or from the server's
// validation refusal — and `support.fieldErrors` holds each of them under a key, byte for byte. This
// swaps a known sentence for the same key in the viewer's language; anything else (a sentence the
// server already translated, or one this table does not know) is shown exactly as it came, never
// half-translated.

import { useTranslations } from "next-intl";
import en from "@/i18n/messages/en/support.json";

/** A field message's key in `support.fieldErrors`. */
type FieldErrorKey = keyof typeof en.fieldErrors;

/** Narrows a catalogue key read back from `Object.entries` to the keys the catalogue has. */
function isFieldErrorKey(key: string): key is FieldErrorKey {
	return key in en.fieldErrors;
}

/** Each English field message, as the contract writes it, with its key. */
const KEY_BY_ENGLISH: ReadonlyMap<string, FieldErrorKey> = new Map(
	Object.entries(en.fieldErrors).flatMap(([key, message]): [string, FieldErrorKey][] =>
		isFieldErrorKey(key) ? [[message, key]] : [],
	),
);

/** A function that renders a field's message in the viewer's language (or as it came, when unknown). */
export function useFieldErrorText(): (message: string | undefined) => string | undefined {
	const t = useTranslations("support.fieldErrors");
	return (message) => {
		if (message === undefined) return undefined;
		const key = KEY_BY_ENGLISH.get(message);
		return key === undefined ? message : t(key);
	};
}
