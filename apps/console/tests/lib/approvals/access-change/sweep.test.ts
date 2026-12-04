// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The interrupted-apply sweep (lib/approvals/access-change/sweep.ts, EDN-P1b #8743), on a fake clock:
// the cutoff is the clock less the grace period; the one update it issues is a compare-and-set on
// `status = 'approved'` and a decision older than the cutoff; it records `failed` with the interrupted
// outcome and nothing else. Against real Postgres, the three cases the issue names (stuck, fresh,
// applied) are tests/integration/access-change-sweep.test.ts.

import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import {
	ACCESS_CHANGE_INTERRUPTED_GRACE_MS,
	ACCESS_CHANGE_INTERRUPTED_OUTCOME,
	finishInterruptedAccessChanges,
	interruptedCutoff,
	runAccessChangeSweep,
} from "@/lib/approvals/access-change/sweep";
import { getServiceDb } from "@/lib/db";

const NOW = new Date("2026-12-04T12:00:00.000Z");

/** A stand-in executor that records the update's SET and WHERE and answers `returned`. */
function fakeDb(returned: { id: string; org_id: string; feature: string }[]) {
	const seen: { table: unknown; set: unknown; where: unknown } = { table: null, set: null, where: null };
	const chain = {
		update: (table: unknown) => {
			seen.table = table;
			return chain;
		},
		set: (values: unknown) => {
			seen.set = values;
			return chain;
		},
		where: (predicate: unknown) => {
			seen.where = predicate;
			return chain;
		},
		returning: async () => returned,
	};
	return { db: chain, seen };
}

/** The captured WHERE predicate rendered as Postgres would receive it. */
function rendered(where: unknown) {
	return new PgDialect().sqlToQuery(where as never);
}

describe("finishInterruptedAccessChanges", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("the grace period is five minutes, and the cutoff is the clock less it", () => {
		expect(ACCESS_CHANGE_INTERRUPTED_GRACE_MS).toBe(5 * 60 * 1000);
		expect(interruptedCutoff(NOW).toISOString()).toBe("2026-12-04T11:55:00.000Z");
	});

	it("is a compare-and-set on approved rows decided before the cutoff, read from the clock", async () => {
		const { db, seen } = fakeDb([]);
		await finishInterruptedAccessChanges(db as never);
		const { sql, params } = rendered(seen.where);
		expect(sql).toMatch(/"access_change_requests"\."status" = \$1 and "access_change_requests"\."decided_at" < \$2/);
		expect(params[0]).toBe("approved");
		expect(new Date(String(params[1])).toISOString()).toBe("2026-12-04T11:55:00.000Z");
	});

	it("moves the clock forward and the cutoff follows: a row decided at noon is caught only after 12:05", async () => {
		vi.setSystemTime(new Date(NOW.getTime() + ACCESS_CHANGE_INTERRUPTED_GRACE_MS + 1));
		const { db, seen } = fakeDb([]);
		await finishInterruptedAccessChanges(db as never);
		const cutoff = new Date(String(rendered(seen.where).params[1]));
		expect(cutoff.getTime()).toBeGreaterThan(NOW.getTime());
	});

	it("records failed with the interrupted outcome, and nothing that would read as applied", async () => {
		const { db, seen } = fakeDb([
			{ id: "r-1", org_id: "o-1", feature: "sso_policy" },
			{ id: "r-2", org_id: "o-2", feature: "scim" },
		]);
		const result = await finishInterruptedAccessChanges(db as never, NOW);
		expect(result).toEqual({ interrupted: 2 });
		expect(seen.set).toMatchObject({ status: "failed", outcome: ACCESS_CHANGE_INTERRUPTED_OUTCOME });
		expect(Object.keys(seen.set as object).sort()).toEqual(["outcome", "status", "updated_at"]);
		expect(ACCESS_CHANGE_INTERRUPTED_OUTCOME).toMatch(/^Interrupted: /);
		expect(ACCESS_CHANGE_INTERRUPTED_OUTCOME.length).toBeLessThanOrEqual(500);
	});

	it("runs on the service role, across every org", async () => {
		const { db } = fakeDb([]);
		vi.mocked(getServiceDb).mockReturnValue(db as never);
		await expect(runAccessChangeSweep()).resolves.toEqual({ interrupted: 0 });
		expect(getServiceDb).toHaveBeenCalledTimes(1);
	});
});
