// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `list_resources` cursor (lib/ai/mcp/list-cursor.ts): opaque, bound to the kind it was minted
// for, refused rather than read as "start over" when it is anything else, and a page of a list read
// whole resumes after the last item returned.

import { describe, expect, it } from "vitest";
import { decodeListCursor, encodeListCursor, seekPage } from "@/lib/ai/mcp/list-cursor";

describe("the list cursor", () => {
	it("round-trips a position for the kind it was minted for", () => {
		const cursor = encodeListCursor("job", "djEsMjAyNi0xMS0yNFQxMDowMDowMC4wMDBaLGox");
		expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(decodeListCursor(cursor, "job")).toBe("djEsMjAyNi0xMS0yNFQxMDowMDowMC4wMDBaLGox");
	});

	it("refuses a cursor of another kind, another version, or none at all", () => {
		expect(decodeListCursor(encodeListCursor("job", "x"), "project")).toBeNull();
		expect(decodeListCursor(Buffer.from(JSON.stringify(["l0", "job", "x"])).toString("base64url"), "job")).toBeNull();
		expect(decodeListCursor("not a cursor!", "job")).toBeNull();
		expect(decodeListCursor(Buffer.from("[").toString("base64url"), "job")).toBeNull();
		expect(decodeListCursor(encodeListCursor("job", ""), "job")).toBeNull();
		expect(decodeListCursor(Buffer.from(JSON.stringify({ kind: "job" })).toString("base64url"), "job")).toBeNull();
		expect(decodeListCursor(Buffer.from(JSON.stringify(["l1", "job"])).toString("base64url"), "job")).toBeNull();
	});
});

describe("seekPage", () => {
	const items = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
	const key = (item: { id: string }) => item.id;

	it("walks the whole list in order, page by page, and ends with no cursor", () => {
		const seen: string[] = [];
		let position: string | undefined;
		for (let i = 0; i < 10; i++) {
			const page = seekPage("project", items, key, position, 2);
			if ("stale" in page) throw new Error("unexpected stale cursor");
			seen.push(...page.items.map(key));
			if (page.next === null) break;
			position = decodeListCursor(page.next, "project") ?? undefined;
		}
		expect(seen).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("says there is no next page when the last page is exactly full", () => {
		expect(seekPage("project", items.slice(0, 4), key, "b", 2)).toEqual({ items: [{ id: "c" }, { id: "d" }], next: null });
	});

	it("calls a position whose item has left the list stale", () => {
		expect(seekPage("project", items, key, "gone", 2)).toEqual({ stale: true });
	});
});
