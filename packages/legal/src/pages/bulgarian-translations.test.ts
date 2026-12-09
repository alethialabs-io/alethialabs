// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Reads a page module beside this test as text, so no page has to be rendered. */
function source(name: string): string {
	return readFileSync(join(__dirname, name), "utf8");
}

/** The English pages that have a separate Bulgarian translation module. */
const TRANSLATED = ["privacy", "cookies", "acceptable-use"] as const;

describe("Bulgarian translations of English-only legal pages", () => {
	it.each(TRANSLATED)("%s.bg.tsx names the exact title its English page renders", (page) => {
		const english = source(`${page}.tsx`);
		const translated = source(`${page}.bg.tsx`).match(/export const TRANSLATES = "([^"]+)";/);
		expect(translated).not.toBeNull();
		const title = translated?.[1] ?? "";
		// The site's frame looks the translation up by the LegalShell title, so a renamed English page
		// would silently drop its translation without this.
		expect(english).toContain(`<LegalShell title="${title}"`);
	});

	it.each(TRANSLATED)("%s.bg.tsx renders the #bg section in Bulgarian and says it is a translation", (page) => {
		const translated = source(`${page}.bg.tsx`);
		expect(translated).toContain('<section id="bg" lang="bg">');
		expect(translated).toContain("(превод на български език)");
		// Precedence matches the Terms: the Bulgarian text has the same force as the English.
		expect(translated).toContain("Двата текста имат еднаква сила");
	});

	it("is registered in the translations index", () => {
		const index = source("bulgarian-translations.ts");
		for (const page of TRANSLATED) expect(index).toContain(`from "./${page}.bg"`);
	});
});
