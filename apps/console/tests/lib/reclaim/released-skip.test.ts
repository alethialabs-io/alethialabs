// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// A RELEASED environment is no longer Alethia's (#6927): the orphan sweep must never pick a job of
// one, because what runs under its label now belongs to the customer. The rule lives in the queue
// read's WHERE, so this renders the predicate the sweep sends and reads it.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen: { where: SQL | null } = { where: null };

vi.mock("@/lib/db", () => {
	const chain = {
		from: () => chain,
		leftJoin: () => chain,
		where: (predicate: SQL) => {
			seen.where = predicate;
			return chain;
		},
		limit: async () => [],
	};
	return { getServiceDb: () => ({ select: () => chain }) };
});
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/observability/heartbeats", () => ({ registerLoop: vi.fn(), superviseLoop: vi.fn() }));
vi.mock("@/lib/reclaim/providers", () => ({ adapterFor: () => null }));

import { sweepOrphans } from "@/lib/reclaim/sweep";

beforeEach(() => {
	seen.where = null;
});

describe("the orphan sweep and a released environment", () => {
	it("leaves every job of a RELEASED environment out of the queue", async () => {
		expect(await sweepOrphans()).toBe(0);
		expect(seen.where).not.toBeNull();
		if (!seen.where) return;
		const { sql } = new PgDialect().sqlToQuery(seen.where);
		expect(sql).toContain(`"project_environments"."status" IS DISTINCT FROM 'RELEASED'`);
		// The queue's own conditions are still there beside it.
		expect(sql).toContain("orphan_risk");
		expect(sql).toContain("orphan_swept_at");
	});
});
