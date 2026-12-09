// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { SECURITY_PAGE, type SecurityInline } from "./security-text";
import { SECURITY_PAGE_BG } from "./security-text.bg";

/** The links in a run of inline text, in order — what a translation must keep pointing at. */
function hrefs(runs: readonly SecurityInline[]): string[] {
	return runs.flatMap((run) => (typeof run === "string" ? [] : [run.href]));
}

/** True when a string contains Cyrillic, i.e. was actually translated. */
function isBulgarian(text: string): boolean {
	return /[А-Яа-я]/.test(text);
}

describe("the Bulgarian security page says what the English one says", () => {
	it("lists the same clouds, in the same order, with the same store-nothing claims", () => {
		expect(SECURITY_PAGE_BG.ledger.rows.map((r) => [r.cloud, r.holdsNothing])).toEqual(
			SECURITY_PAGE.ledger.rows.map((r) => [r.cloud, r.holdsNothing]),
		);
		expect(SECURITY_PAGE_BG.ledger.columns).toHaveLength(SECURITY_PAGE.ledger.columns.length);
	});

	it("links to the same documents and the same addresses", () => {
		expect(SECURITY_PAGE_BG.related.links.map((l) => l.href)).toEqual(SECURITY_PAGE.related.links.map((l) => l.href));
		expect(SECURITY_PAGE_BG.cards.map((c) => hrefs(c.body))).toEqual(SECURITY_PAGE.cards.map((c) => hrefs(c.body)));
		expect(hrefs(SECURITY_PAGE_BG.related.note)).toEqual(hrefs(SECURITY_PAGE.related.note));
	});

	it("is in Bulgarian everywhere a reader sees words", () => {
		const words = [
			SECURITY_PAGE_BG.metadata.title,
			SECURITY_PAGE_BG.metadata.description,
			SECURITY_PAGE_BG.statement.lead,
			SECURITY_PAGE_BG.statement.rest,
			SECURITY_PAGE_BG.ledger.label,
			SECURITY_PAGE_BG.ledger.caption,
			...SECURITY_PAGE_BG.ledger.columns,
			...SECURITY_PAGE_BG.ledger.rows.flatMap((r) => [r.access, r.stored, r.revoke]),
			...SECURITY_PAGE_BG.cards.map((c) => c.label),
			SECURITY_PAGE_BG.related.label,
			SECURITY_PAGE_BG.related.lastUpdated,
			...SECURITY_PAGE_BG.related.links.map((l) => l.label),
		];
		expect(words.filter((w) => !isBulgarian(w))).toEqual([]);
	});

	it("keeps the English page's date", () => {
		expect(SECURITY_PAGE.related.lastUpdated).toContain("November 22, 2026");
		expect(SECURITY_PAGE_BG.related.lastUpdated).toContain("22 ноември 2026");
	});
});
