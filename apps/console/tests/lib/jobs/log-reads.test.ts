// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	/** The job row the visibility read answers; empty is a job the reader cannot see. */
	job: [{ id: "job-1" }] as unknown[],
	executed: [] as unknown[],
	executeRows: [] as unknown[],
	scope: null as unknown,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorize: async () => ({ userId: "u-1", orgId: "o-1" }) }));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: async () => undefined }));
vi.mock("@/lib/db", () => ({
	withScope: async (scope: unknown, fn: (tx: unknown) => Promise<unknown>) => {
		h.scope = scope;
		const tx = {
			execute: async (q: unknown) => {
				h.executed.push(q);
				return h.executeRows;
			},
			select: () => ({
				from: () => ({
					where: () => ({ limit: async () => h.job }),
				}),
			}),
		};
		return fn(tx);
	},
}));

import { findInJobLog, readJobLogWindow } from "@/lib/jobs/log-reads";

beforeEach(() => {
	h.job = [{ id: "job-1" }];
	h.executed = [];
	h.executeRows = [];
});

describe("findInJobLog — find over the whole log (Jobs S7)", () => {
	it("returns the matching line numbers and the count of every match, in the reader's scope", async () => {
		h.executeRows = [
			{ n: "12", total: "3" },
			{ n: 400, total: 3 },
			{ n: "48001", total: "3" },
		];
		expect(await findInJobLog("job-1", "Error")).toEqual({ lines: [12, 400, 48001], total: 3 });
		expect(h.scope).toEqual({ ownerId: "u-1", orgId: "o-1" });
		expect(h.executed).toHaveLength(1);
	});

	it("answers no matches as an empty list and a zero count", async () => {
		expect(await findInJobLog("job-1", "nothing")).toEqual({ lines: [], total: 0 });
	});

	it("refuses a job the reader cannot see, before reading its log", async () => {
		h.job = [];
		await expect(findInJobLog("job-1", "x")).rejects.toMatchObject({ kind: "not-found" });
		expect(h.executed).toHaveLength(0);
	});
});

describe("readJobLogWindow — a window read by line number (Jobs S7)", () => {
	it("reads from the line asked for, one row per LINE, and stamps times as ISO strings", async () => {
		h.executeRows = [
			{ id: "9", ord: "1", line: "a", stream_type: "STDOUT", created_at: new Date("2026-12-26T13:00:00Z") },
			{ id: 9, ord: 2, line: "b", stream_type: "STDOUT", created_at: "2026-12-26 13:00:00+00" },
		];
		expect(await readJobLogWindow("job-1", 40_001, 100)).toEqual({
			first: 40_001,
			lines: [
				{ id: 9, ord: 1, text: "a", stream_type: "STDOUT", created_at: "2026-12-26T13:00:00.000Z" },
				{ id: 9, ord: 2, text: "b", stream_type: "STDOUT", created_at: "2026-12-26T13:00:00.000Z" },
			],
		});
		expect(h.executed).toHaveLength(1);
	});

	it("refuses a job the reader cannot see, before reading its log", async () => {
		h.job = [];
		await expect(readJobLogWindow("job-1", 1, 10)).rejects.toMatchObject({ kind: "not-found" });
		expect(h.executed).toHaveLength(0);
	});
});
