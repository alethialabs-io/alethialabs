// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bulgarian catalogue says everything the English one says, with the same arguments.
//
// English is the source (i18n/messages/index.ts). A key English has and Bulgarian lacks would show a
// Bulgarian buyer a raw key, or throw; a key only Bulgarian has is dead text nobody reviews. An
// argument that differs — `{amount}` in English, `{price}` in Bulgarian — renders a hole where the
// number should be, which no type catches because a JSON import widens every message to `string`.
// Rich-text tags (`<link>…</link>`) are compared the same way: a tag English wraps and Bulgarian
// drops loses its link.
//
// The type check (`MESSAGES` is typed by the English shape) catches a MISSING namespace or key at
// compile time; this test is the one that also sees extras and arguments, and it names the key.

import { describe, expect, it } from "vitest";
import { EN_MESSAGES, MESSAGES } from "@/i18n/messages";
import { LOCALES, resolveLocale } from "@/i18n/locales";

type Tree = { readonly [key: string]: string | Tree };

/** Every leaf of a catalogue as `dotted.key → message`. */
function flatten(tree: Tree, prefix = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const [key, value] of Object.entries(tree)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (typeof value === "string") out.set(path, value);
		else for (const [k, v] of flatten(value, path)) out.set(k, v);
	}
	return out;
}

/** A message's argument names and rich-text tags, sorted — the parts a translation must keep. */
function slots(message: string): string[] {
	const args = [...message.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((m) => `{${m[1]}}`);
	const tags = [...message.matchAll(/<([A-Za-z_]\w*)>/g)].map((m) => `<${m[1]}>`);
	return [...new Set([...args, ...tags])].sort();
}

const english = flatten(EN_MESSAGES);

describe("message catalogues", () => {
	it("English is not empty (a parity test over nothing passes)", () => {
		expect(english.size).toBeGreaterThan(50);
	});

	for (const locale of LOCALES.filter((l) => l !== "en")) {
		const other = flatten(MESSAGES[locale]);

		it(`${locale} has exactly the English keys`, () => {
			expect([...english.keys()].filter((k) => !other.has(k))).toEqual([]);
			expect([...other.keys()].filter((k) => !english.has(k))).toEqual([]);
		});

		it(`${locale} keeps every argument and tag of each English message`, () => {
			const mismatched = [...english].flatMap(([key, source]) => {
				const target = other.get(key);
				if (target === undefined) return [];
				const want = slots(source).join(" ");
				const got = slots(target).join(" ");
				return want === got ? [] : [`${key}: en [${want}] ${locale} [${got}]`];
			});
			expect(mismatched).toEqual([]);
		});

		it(`${locale} has no empty message`, () => {
			expect([...other].filter(([, v]) => v.trim() === "").map(([k]) => k)).toEqual([]);
		});
	}
});

describe("resolveLocale", () => {
	const BILLING = "/acme/~/settings/billing";

	it("the saved setting wins over the browser, on any route", () => {
		expect(resolveLocale("bg", "en-US,en;q=0.9", "/acme/projects")).toBe("bg");
		expect(resolveLocale("en", "bg-BG,bg;q=0.9", BILLING)).toBe("en");
	});

	it("with nothing saved, every route outside the purchase path is English", () => {
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9", "/acme/projects")).toBe("en");
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9", "/login")).toBe("en");
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9", "/dashboard")).toBe("en");
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9", "/acme/~/settings/members")).toBe("en");
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9", "/startup")).toBe("en");
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9", null)).toBe("en");
	});

	it("with nothing saved, the purchase path follows the browser's first supported language", () => {
		expect(resolveLocale(undefined, "bg-BG,bg;q=0.9,en;q=0.8", BILLING)).toBe("bg");
		expect(resolveLocale(undefined, "bg-BG", `${BILLING}/invoices`)).toBe("bg");
		expect(resolveLocale(undefined, "bg-BG", "/checkout/return")).toBe("bg");
		expect(resolveLocale(undefined, "bg-BG", "/start")).toBe("bg");
		expect(resolveLocale(undefined, "bg-BG", "/accept-terms")).toBe("bg");
		expect(resolveLocale(undefined, "de-DE,bg;q=0.7,en;q=0.9", BILLING)).toBe("en");
		expect(resolveLocale(undefined, "de-DE,bg;q=0.7", BILLING)).toBe("bg");
	});

	it("an unknown cookie, a refusal or no header falls back to English", () => {
		expect(resolveLocale("fr", null, BILLING)).toBe("en");
		expect(resolveLocale(undefined, "bg;q=0", BILLING)).toBe("en");
		expect(resolveLocale(undefined, null, BILLING)).toBe("en");
	});
});
