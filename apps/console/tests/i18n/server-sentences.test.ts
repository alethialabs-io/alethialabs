// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The server's sentences (i18n/sentences): every language says each one with the same values, and
// the boundary translation swaps a whole message or nothing.
//
// `localizeSentence` recognises a sentence by its English text, so two keys with the same English
// would make the Bulgarian depend on which one the lookup met first; that is asserted here too.

import { describe, expect, it } from "vitest";
import { LOCALES } from "@/i18n/locales";
import { localizeSentence, SENTENCES, sentence, sentenceIn } from "@/i18n/sentences";
import { planHistoryWords } from "@/lib/gifts/plan-history";

/** A sentence's `{value}` names, sorted. */
function values(text: string): string {
	return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(" ");
}

const english = Object.entries(SENTENCES.en);

describe("server sentences", () => {
	it("English is not empty (a parity test over nothing passes)", () => {
		expect(english.length).toBeGreaterThan(50);
	});

	for (const locale of LOCALES.filter((l) => l !== "en")) {
		const table: Readonly<Record<string, string>> = SENTENCES[locale];

		it(`${locale} has exactly the English keys`, () => {
			expect(Object.keys(table).sort()).toEqual(english.map(([k]) => k).sort());
		});

		it(`${locale} names the same values in each sentence, and none is empty`, () => {
			const wrong = english.flatMap(([key, source]) => {
				const target = table[key] ?? "";
				return target.trim() === "" || values(target) !== values(source) ? [key] : [];
			});
			expect(wrong).toEqual([]);
		});
	}

	it("no two sentences share their English (the reverse lookup would be ambiguous)", () => {
		const seen = new Map<string, string>();
		const duplicates = english.flatMap(([key, text]) => {
			const other = seen.get(text);
			seen.set(text, key);
			return other === undefined ? [] : [`${other} = ${key}`];
		});
		expect(duplicates).toEqual([]);
	});
});

describe("localizeSentence", () => {
	it("returns English untouched", () => {
		const text = sentence("purchaseInProgress");
		expect(localizeSentence(text, "en")).toBe(text);
	});

	it("translates a known sentence", () => {
		expect(localizeSentence(sentence("noPermission"), "bg")).toBe(sentenceIn("noPermission", "bg"));
	});

	it("translates a message composed of several sentences, sentence by sentence", () => {
		const composite = `${sentence("holdRefundIssued")} ${sentence("holdRefundPendingTail")}`;
		expect(localizeSentence(composite, "bg")).toBe(
			`${sentenceIn("holdRefundIssued", "bg")} ${sentenceIn("holdRefundPendingTail", "bg")}`,
		);
	});

	it("leaves a message it does not wholly know in English, never half translated", () => {
		const partial = `${sentence("noPermission")} Something the catalogue never said.`;
		expect(localizeSentence(partial, "bg")).toBe(partial);
		expect(localizeSentence("Stripe is unreachable.", "bg")).toBe("Stripe is unreachable.");
		expect(localizeSentence("", "bg")).toBe("");
	});

	it("fills a sentence's own values in its language", () => {
		const bg = sentenceIn("trialFailedWithReference", "bg", { ref: "ABC123" });
		expect(bg).toContain("ABC123");
		expect(bg).not.toBe(sentence("trialFailedWithReference", { ref: "ABC123" }));
	});
});

describe("planHistoryWords", () => {
	it("English by default, in the words the timeline always used", () => {
		const words = planHistoryWords();
		expect(words.text("organizationCreated")).toBe("Organization created");
		expect(words.text("months", { count: 1 })).toBe("1 month");
		expect(words.text("days", { count: 14 })).toBe("14 days");
		expect(words.dateLocale).toBe("en-GB");
	});

	it("Bulgarian, with Bulgarian plurals and dates", () => {
		const words = planHistoryWords("bg");
		expect(words.text("organizationCreated")).toBe("Организацията е създадена");
		expect(words.text("months", { count: 3 })).toBe("3 месеца");
		expect(words.text("days", { count: 1 })).toBe("1 ден");
		expect(words.dateLocale).toBe("bg-BG");
	});
});
