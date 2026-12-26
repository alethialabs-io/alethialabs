// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The ascending keyset mode (approvals final design 2026-12-26 §9 item 4): its cursor carries its
// order, and the in-memory pager walks soonest first without a gap or a repeat.

import { describe, expect, it } from "vitest";
import {
	decodeKeysetAscCursor,
	decodeKeysetCursor,
	encodeKeysetAscCursor,
	encodeKeysetCursor,
	keysetAscPageInMemory,
	type KeysetPosition,
} from "@/lib/queries/keyset";

const ID_A = "00000000-0000-4000-8000-00000000000a";
const ID_B = "00000000-0000-4000-8000-00000000000b";

describe("the ascending cursor", () => {
	it("round-trips, truncated to the millisecond", () => {
		const raw = encodeKeysetAscCursor({ at: "2026-12-26T10:00:00.123Z", id: ID_A });
		expect(decodeKeysetAscCursor(raw)).toEqual({ at: "2026-12-26T10:00:00.123Z", id: ID_A });
	});

	it("is not a descending cursor, and a descending one is not it", () => {
		const asc = encodeKeysetAscCursor({ at: "2026-12-26T10:00:00.000Z", id: ID_A });
		const desc = encodeKeysetCursor({ at: "2026-12-26T10:00:00.000Z", id: ID_A });
		expect(decodeKeysetCursor(asc)).toBeNull();
		expect(decodeKeysetAscCursor(desc)).toBeNull();
	});

	it("refuses garbage and a wrong id kind", () => {
		expect(decodeKeysetAscCursor("")).toBeNull();
		expect(decodeKeysetAscCursor("not base64!")).toBeNull();
		expect(decodeKeysetAscCursor(encodeKeysetAscCursor({ at: "2026-12-26T10:00:00.000Z", id: "x" }))).toBeNull();
	});
});

describe("keysetAscPageInMemory", () => {
	const rows = [
		{ id: ID_B, at: "2026-12-26T10:00:00.000Z" },
		{ id: ID_A, at: "2026-12-26T10:00:00.000Z" },
		{ id: "00000000-0000-4000-8000-00000000000c", at: "2026-12-26T09:00:00.000Z" },
	];
	const keyOf = (r: { id: string; at: string }) => ({ at: r.at, id: r.id });

	it("walks soonest first, ties by id, with no gap or repeat", () => {
		const seen: string[] = [];
		let cursor: string | null = null;
		for (let i = 0; i < 5; i++) {
			const position: KeysetPosition | undefined = cursor ? (decodeKeysetAscCursor(cursor) ?? undefined) : undefined;
			const page: { rows: { id: string; at: string }[]; nextCursor: string | null } = keysetAscPageInMemory(rows, { cursor: position, limit: 1 }, keyOf);
			seen.push(...page.rows.map((r) => r.id));
			cursor = page.nextCursor;
			if (!cursor) break;
		}
		expect(seen).toEqual(["00000000-0000-4000-8000-00000000000c", ID_A, ID_B]);
	});

	it("says there is no next page when the last row is on this one", () => {
		expect(keysetAscPageInMemory(rows, { limit: 3 }, keyOf).nextCursor).toBeNull();
	});
});
