// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE SENTENCES THE SERVER SAYS, in every interface language.
//
// They began as the purchase path's (below). Since #10094 (feedback system, batch 9) every refusal a
// server action raises with a fixed English sentence is read from here too, so a Bulgarian reader no
// longer meets "Project not found." verbatim: the action raises `sentence("projectNotFound")`, and the
// boundary below translates it. A refusal that carries a value (a name, a count) is not one of these
// until it is rewritten as a sentence with a `{value}`.
//
// The purchase path's refusals are written on the server, deep inside the billing actions and the
// pure modules they call (the payment-hold copy, the eligibility gate, the paid-order checks), and
// they travel to the browser as plain strings: an `ActionRefusal`'s message, a `refused` result, a
// setup's clause. Threading the request's language through every one of those helpers would touch
// most of the billing code for a change that is about words, so the split is:
//
//   - THE SOURCE stays English and stays where it was. Each constant is now READ from `en.json` by
//     `sentence(key)`, so its text is byte-identical to before and every test that asserts it still
//     does, and the catalogue cannot drift from the code: the code's sentence IS the catalogue entry.
//   - THE BOUNDARY translates. Where a sentence leaves the server (`defineAction`'s refusal mapping,
//     and the few actions that return a sentence as data), `localizeSentence` swaps it for the same
//     key in the request's language. A message made of several catalogue sentences, as the
//     payment-hold copy composes them, is translated sentence by sentence.
//
// What this deliberately does NOT do: guess. A message is translated only when ALL of it is made of
// known sentences; anything else (a sentence with a name or a date in it, an error the code built
// for a log) is returned exactly as it came, in English, rather than as half a translation. The few
// sentences that carry a value (a date, a reference) are rendered in the request's language where
// they are raised, with `sentenceIn`.
//
// Not the next-intl catalogue (`i18n/messages`), on purpose: these are never rendered by a client
// component, so they are not shipped to every browser in the provider's payload, and they use only
// `{name}` substitution, never ICU plurals or tags. `tests/i18n/catalogue-parity.test.ts` holds the
// two languages to the same keys and arguments.

import { LEGAL_ENTITY } from "@repo/legal/entity";
import type { Locale } from "../locales";
import bg from "./bg.json";
import en from "./en.json";

/** A server sentence's name. English is the source, so its keys are the set. */
export type SentenceKey = keyof typeof en;

/** Every language's sentences. Typed by the English keys, so a language missing one fails to compile. */
export const SENTENCES: Readonly<Record<Locale, Readonly<Record<SentenceKey, string>>>> = { en, bg };

/** The values every sentence may name without being given them: the published support inbox. */
const FIXED_VALUES: Readonly<Record<string, string>> = { supportEmail: LEGAL_ENTITY.supportEmail };

/** A sentence's own values, such as a date or a reference. */
export type SentenceValues = Readonly<Record<string, string>>;

/** Fills each `{name}` in `template` from `values`, then the fixed values; an unknown name is left as written. */
function render(template: string, values: SentenceValues = {}): string {
	return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? FIXED_VALUES[name] ?? whole);
}

/** The English sentence `key`, with `values` filled in — what the server's code holds and its tests assert. */
export function sentence(key: SentenceKey, values?: SentenceValues): string {
	return render(SENTENCES.en[key], values);
}

/** The sentence `key` in `locale`, with `values` filled in — for a sentence that carries a value. */
export function sentenceIn(key: SentenceKey, locale: Locale, values?: SentenceValues): string {
	return render(SENTENCES[locale][key], values);
}

/** Each language's sentences as plain string maps, for the lookup below. */
const TABLES: Readonly<Record<Locale, ReadonlyMap<string, string>>> = {
	en: new Map(Object.entries(SENTENCES.en)),
	bg: new Map(Object.entries(SENTENCES.bg)),
};

/**
 * Every English sentence that needs no value of its own, as rendered, with its key — longest first, so
 * the segmenter tries a sentence before any shorter one it begins with. A sentence that still names a
 * value after the fixed ones are filled in is left out: its English cannot be recognised.
 */
const ENGLISH: ReadonlyArray<readonly [text: string, key: string]> = [...TABLES.en]
	.map(([key, template]) => [render(template), key] as const)
	.filter(([text]) => !/\{\w+\}/.test(text))
	.sort((a, b) => b[0].length - a[0].length);

/**
 * The keys whose English sentences, separated by whitespace, make up exactly `message`; null when any
 * part of it is not a known sentence. A small memoised search over the positions, so a sentence that
 * is the start of a longer one cannot strand the rest of the message.
 */
function segment(message: string): string[] | null {
	const text = message.trim();
	const memo = new Map<number, string[] | null>();
	const from = (at: number): string[] | null => {
		if (at === text.length) return [];
		const known = memo.get(at);
		if (known !== undefined) return known;
		let found: string[] | null = null;
		for (const [english, key] of ENGLISH) {
			if (!text.startsWith(english, at)) continue;
			let next = at + english.length;
			if (next < text.length && !/\s/.test(text.charAt(next))) continue;
			while (next < text.length && /\s/.test(text.charAt(next))) next++;
			const rest = from(next);
			if (rest) {
				found = [key, ...rest];
				break;
			}
		}
		memo.set(at, found);
		return found;
	};
	return text === "" ? null : from(0);
}

/**
 * `message` in `locale`, when every part of it is a known English sentence; otherwise `message` as it
 * came. English is returned untouched, so an English request sees exactly what the code said.
 */
export function localizeSentence(message: string, locale: Locale): string {
	if (locale === "en") return message;
	const keys = segment(message);
	if (!keys) return message;
	const table = TABLES[locale];
	const parts: string[] = [];
	for (const key of keys) {
		const template = table.get(key);
		if (template === undefined) return message;
		parts.push(render(template));
	}
	return parts.join(" ");
}
