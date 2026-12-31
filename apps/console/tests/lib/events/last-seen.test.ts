// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10665 (A-36): the server-side "seen up to here" mark. The input a client sends is parsed before any
// write, the upsert names the person, the org and the surface and keeps the greater id, and the "new"
// test is strict. The database half (forward-only against a real row, RLS) is
// tests/integration/event-contract.test.ts.

import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ values: vi.fn(), conflict: vi.fn(), returning: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		insert: () => ({
			values: (v: unknown) => {
				h.values(v);
				return {
					onConflictDoUpdate: (c: unknown) => {
						h.conflict(c);
						return { returning: h.returning };
					},
				};
			},
		}),
	}),
}));

import { isNewSince, markSeen, markSeenInputSchema } from "@/lib/events/last-seen";

beforeEach(() => {
	vi.clearAllMocks();
	h.returning.mockResolvedValue([{ lastSeenActivityId: 42, seenAt: new Date(0) }]);
});

describe("markSeenInputSchema", () => {
	it("takes a surface and a positive row id, or null", () => {
		expect(markSeenInputSchema.parse({ surface: "activity", lastSeenActivityId: 42 })).toEqual({ surface: "activity", lastSeenActivityId: 42 });
		expect(markSeenInputSchema.parse({ surface: "notifications", lastSeenActivityId: null }).lastSeenActivityId).toBeNull();
	});

	it("refuses another surface, a negative or fractional id, and a missing id", () => {
		expect(() => markSeenInputSchema.parse({ surface: "billing", lastSeenActivityId: 1 })).toThrow();
		expect(() => markSeenInputSchema.parse({ surface: "activity", lastSeenActivityId: -1 })).toThrow();
		expect(() => markSeenInputSchema.parse({ surface: "activity", lastSeenActivityId: 1.5 })).toThrow();
		expect(() => markSeenInputSchema.parse({ surface: "activity" })).toThrow();
	});
});

describe("markSeen", () => {
	it("writes the person's own row and keeps the greater id on conflict", async () => {
		await expect(markSeen({ orgId: "org-1", userId: "user-1" }, { surface: "activity", lastSeenActivityId: 42 })).resolves.toEqual({
			lastSeenActivityId: 42,
			seenAt: new Date(0),
		});
		expect(h.values).toHaveBeenCalledWith({ org_id: "org-1", user_id: "user-1", surface: "activity", last_seen_activity_id: 42 });
		const [conflict] = h.conflict.mock.calls[0] ?? [];
		const set = conflict?.set?.last_seen_activity_id;
		if (!(set instanceof SQL)) throw new Error("the conflict update is not a SQL expression");
		expect(new PgDialect().sqlToQuery(set).sql).toBe('greatest("activity_last_seen"."last_seen_activity_id", excluded.last_seen_activity_id)');
	});

	it("writes nothing for an input it refuses", async () => {
		await expect(markSeen({ orgId: "org-1", userId: "user-1" }, { surface: "activity", lastSeenActivityId: "42; drop" })).rejects.toThrow();
		expect(h.values).not.toHaveBeenCalled();
	});
});

describe("isNewSince", () => {
	it("marks only rows above the mark, and nothing before a first visit", () => {
		const mark = { lastSeenActivityId: 10, seenAt: new Date() };
		expect(isNewSince(mark, 11)).toBe(true);
		expect(isNewSince(mark, 10)).toBe(false);
		expect(isNewSince(null, 11)).toBe(false);
		expect(isNewSince({ lastSeenActivityId: null, seenAt: new Date() }, 11)).toBe(false);
	});
});
