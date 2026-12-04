// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-G7b (#6937, founder ruling 2026-12-04): each sync report is kept on the merge's newest sync job,
// so the board can say why a sync failed, link its check and say when it synced.

import { beforeEach, describe, expect, it, vi } from "vitest";

/** The fake database's state. */
interface FakeState {
	/** What the newest-attempt read answers. */
	attempt: { id: string; metadata: unknown } | null;
	/** The `set` payloads of every update. */
	updates: unknown[];
	fail: boolean;
}

const db = vi.hoisted((): FakeState => ({ attempt: null, updates: [], fail: false }));

/** A select chain that answers the newest attempt, and an update chain that records its `set`. */
function fakeDb() {
	const select = {
		from: () => select,
		where: () => select,
		orderBy: () => select,
		limit: async () => {
			if (db.fail) throw new Error("database is unavailable");
			return db.attempt ? [db.attempt] : [];
		},
	};
	return {
		select: () => select,
		update: () => ({
			set: (value: unknown) => {
				db.updates.push(value);
				return { where: async () => undefined };
			},
		}),
	};
}
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb() }));
vi.mock("@/lib/git/sync/last-merge", () => ({ latestMergedPullRequest: vi.fn() }));
vi.mock("@/lib/git/sync/store", () => ({ anySyncAttempt: () => undefined }));

const { readRecordedReport, recordSyncReport, SYNC_REPORT_KEY } = await import("@/lib/git/sync/recorded");

const TARGET = { pullRequestId: "pr-1", mergeSha: "8d41b07ff0e1d2c3b4a5", projectId: "p-1" };

beforeEach(() => {
	db.attempt = null;
	db.updates.length = 0;
	db.fail = false;
});

describe("readRecordedReport", () => {
	it("reads a recorded report, and nothing from metadata without one or with a malformed one", () => {
		const record = { input: { outcome: "failed", reason: "write_refused" }, check_run_id: "991", reported_at: "2026-12-04T10:00:00.000Z" };
		expect(readRecordedReport({ [SYNC_REPORT_KEY]: record })).toEqual(record);
		expect(readRecordedReport({ design_file_result: {} })).toBeNull();
		expect(readRecordedReport({ [SYNC_REPORT_KEY]: { input: { outcome: "failed", reason: "made_up" } } })).toBeNull();
		expect(readRecordedReport(null)).toBeNull();
	});

	it("refuses a report carrying a key the check's allow-list does not have", () => {
		const record = { input: { outcome: "syncing", extra: "x" }, check_run_id: null, reported_at: "2026-12-04T10:00:00.000Z" };
		expect(readRecordedReport({ [SYNC_REPORT_KEY]: record })).toBeNull();
	});
});

describe("recordSyncReport", () => {
	it("writes nothing when the merge has no sync job", async () => {
		await recordSyncReport(TARGET, { outcome: "failed", reason: "no_actor" }, null);
		expect(db.updates).toEqual([]);
	});

	it("records on the newest attempt", async () => {
		db.attempt = { id: "job-1", metadata: {} };
		await recordSyncReport(TARGET, { outcome: "failed", reason: "write_refused" }, "991");
		expect(db.updates).toHaveLength(1);
	});

	it("never throws: a database that cannot answer fails the record, not the sync", async () => {
		db.fail = true;
		await expect(recordSyncReport(TARGET, { outcome: "syncing" }, null)).resolves.toBeUndefined();
	});
});
