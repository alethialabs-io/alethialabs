// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The 64 KB cap on the documents a read tool answers (lib/ai/mcp/result-cap.ts): a cut keeps the
// document's shape and a leading part of every list, counts bytes rather than characters, and leaves a
// document under the cap exactly as it was.

import { describe, expect, it } from "vitest";
import { capList, capObjectLists, jsonBytes, RESULT_FIELD_BYTES } from "@/lib/ai/mcp/result-cap";

describe("capList", () => {
	it("keeps a list that fits whole", () => {
		expect(capList([1, 2, 3])).toEqual({ items: [1, 2, 3], omitted: 0 });
	});

	it("keeps the longest leading part whose JSON fits, in order", () => {
		const items = ["a".repeat(10), "b".repeat(10), "c".repeat(10)];
		// ["aaaaaaaaaa","bbbbbbbbbb"] is 27 bytes; a third item would make it 40.
		expect(capList(items, 30)).toEqual({ items: items.slice(0, 2), omitted: 1 });
	});

	it("counts UTF-8 bytes, not characters", () => {
		const wide = "\u{1F600}".repeat(10); // 40 bytes, 20 UTF-16 units
		expect(capList([wide], 30)).toEqual({ items: [], omitted: 1 });
	});
});

describe("capObjectLists", () => {
	it("leaves a document under the cap as it was", () => {
		const doc = { a: [1, 2], b: "x" };
		expect(capObjectLists(doc)).toEqual({ doc, omitted: 0 });
	});

	it("fills the lists round-robin, so none is emptied for another, and keeps every other field", () => {
		const row = "x".repeat(1000);
		const doc = { name: "acct", big: Array.from({ length: 200 }, () => row), small: ["eu-west-1"] };
		const { doc: cut, omitted } = capObjectLists(doc);
		expect(cut.name).toBe("acct");
		expect(cut.small).toEqual(["eu-west-1"]);
		const big = cut.big;
		expect(Array.isArray(big) && big.length > 0 && big.length < 200).toBe(true);
		expect(jsonBytes(cut)).toBeLessThanOrEqual(RESULT_FIELD_BYTES);
		expect(omitted).toBe(200 - (Array.isArray(big) ? big.length : 0));
	});

	it("empties every list when the other fields alone are over the cap", () => {
		const doc = { blob: "x".repeat(RESULT_FIELD_BYTES), list: [1, 2, 3] };
		expect(capObjectLists(doc)).toEqual({ doc: { blob: doc.blob, list: [] }, omitted: 3 });
	});
});
