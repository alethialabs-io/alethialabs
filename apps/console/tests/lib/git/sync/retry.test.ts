// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: retrying a failed sync. With recording collaborators:
//   - a git-managed project retries its newest merge when that merge is not its last synced commit,
//     as the NEXT attempt of the same merge commit, through the merge's own entry point;
//   - a switching project retries its switch's merged pull request through the switch's entry point;
//   - nothing failed (synced, nothing merged, no target, a switch not merged) is refused, and queues
//     nothing;
//   - a retry while an attempt runs answers with that attempt and queues nothing (idempotent per merge
//     commit);
//   - a refusal of the entry point is the retry's refusal.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

import type { DesignSource, SyncAttempts } from "@/lib/git/sync/last-merge";
import { type RetryDeps, RETRY_REFUSAL_TEXT, retryRefusalError, retrySync } from "@/lib/git/sync/retry";
import type { SyncQueueOutcome } from "@/lib/git/sync/sync";

const PROJECT = "7c1d2e3f-0000-4000-8000-000000000001";
const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const MERGE = "c".repeat(40);
const OLDER = "d".repeat(40);

/** A git-managed project synced to `lastSyncedSha`. */
function gitSource(overrides: Partial<DesignSource> = {}): DesignSource {
	return {
		projectId: PROJECT,
		mode: "git",
		repoRowId: "repo-row",
		repository: "acme/shop",
		branch: "main",
		path: "alethia.yaml",
		lastSyncedSha: OLDER,
		...overrides,
	};
}

/** Recording collaborators: the newest merge is `MERGE`, its only attempt failed. */
function deps(overrides: Partial<RetryDeps> = {}) {
	const queued: SyncQueueOutcome = { kind: "queued", jobId: "retry-job", created: true };
	return {
		readDesignSource: vi.fn(async (): Promise<DesignSource | null> => gitSource()),
		latestMergedPullRequest: vi.fn(async () => ({ id: PR, number: 12, state: "merged" as const, mergeSha: MERGE })),
		latestProposalRender: vi.fn(async () => ({ status: "SUCCESS" as const, createdAt: new Date("2026-12-02T09:00:00Z") })),
		latestSwitchPullRequest: vi.fn(async () => ({ id: PR, number: 3, state: "merged" as const, mergeSha: MERGE })),
		syncAttempts: vi.fn(async (): Promise<SyncAttempts> => ({ count: 1, latest: { id: "first-job", status: "FAILED", metadata: null } })),
		startMergeSync: vi.fn(async () => queued),
		startSwitchSync: vi.fn(async () => queued),
		...overrides,
	} satisfies RetryDeps;
}

describe("retrying a git-managed project's sync", () => {
	it("queues the next attempt of the newest merge through the merge's own entry point", async () => {
		const d = deps();
		expect(await retrySync("org-a", PROJECT, d)).toEqual({
			ok: true,
			jobId: "retry-job",
			created: true,
			mergeSha: MERGE,
			pullRequestNumber: 12,
			attempt: 1,
		});
		expect(d.readDesignSource).toHaveBeenCalledWith(PROJECT, "org-a");
		expect(d.latestMergedPullRequest).toHaveBeenCalledWith("repo-row", "main");
		expect(d.syncAttempts).toHaveBeenCalledWith(PROJECT, PR, MERGE);
		expect(d.startMergeSync).toHaveBeenCalledWith(PR, 1);
		expect(d.startSwitchSync).not.toHaveBeenCalled();
	});

	it("answers with the running attempt instead of queueing another", async () => {
		const d = deps({ syncAttempts: vi.fn(async () => ({ count: 2, latest: { id: "running-job", status: "PROCESSING" as const, metadata: null } })) });
		expect(await retrySync("org-a", PROJECT, d)).toEqual(expect.objectContaining({ ok: true, jobId: "running-job", created: false, attempt: 1 }));
		expect(d.startMergeSync).not.toHaveBeenCalled();
	});

	it("queues attempt 0 for a merge whose sync was never queued", async () => {
		const d = deps({ syncAttempts: vi.fn(async () => ({ count: 0, latest: null })) });
		await retrySync("org-a", PROJECT, d);
		expect(d.startMergeSync).toHaveBeenCalledWith(PR, 0);
	});

	it("refuses when the newest merge is synced, nothing merged, or the project has no design repository", async () => {
		for (const d of [
			deps({ readDesignSource: vi.fn(async () => gitSource({ lastSyncedSha: MERGE })) }),
			deps({ latestMergedPullRequest: vi.fn(async () => null) }),
			deps({ readDesignSource: vi.fn(async () => gitSource({ mode: "ui", repoRowId: null, branch: null })) }),
		]) {
			expect(await retrySync("org-a", PROJECT, d)).toEqual({ ok: false, reason: "nothing_failed" });
			expect(d.startMergeSync).not.toHaveBeenCalled();
			expect(d.startSwitchSync).not.toHaveBeenCalled();
		}
	});

	it("refuses a project outside the caller's org", async () => {
		expect(await retrySync("org-b", PROJECT, deps({ readDesignSource: vi.fn(async () => null) }))).toEqual({ ok: false, reason: "not_found" });
	});

	it("passes the entry point's refusal on, an already-synced merge as nothing failed", async () => {
		for (const [reason, want] of [
			["no_actor", "no_actor"],
			["not_live", "not_live"],
			["no_host", "no_host"],
			["file_removed", "file_removed"],
			["already_synced", "nothing_failed"],
		] as const) {
			const d = deps({ startMergeSync: vi.fn(async (): Promise<SyncQueueOutcome> => ({ kind: "not_queued", reason })) });
			expect(await retrySync("org-a", PROJECT, d)).toEqual({ ok: false, reason: want });
		}
	});
});

describe("retrying a switch's first sync", () => {
	const switching = () => gitSource({ mode: "ui", lastSyncedSha: null });

	it("queues the next attempt of the switch's merged pull request through the switch's entry point", async () => {
		const d = deps({ readDesignSource: vi.fn(async () => switching()) });
		expect(await retrySync("org-a", PROJECT, d)).toEqual(expect.objectContaining({ ok: true, pullRequestNumber: 3, attempt: 1 }));
		expect(d.latestSwitchPullRequest).toHaveBeenCalledWith("repo-row", "main", new Date("2026-12-02T09:00:00Z"));
		expect(d.startSwitchSync).toHaveBeenCalledWith(PR, PROJECT, 1);
		expect(d.startMergeSync).not.toHaveBeenCalled();
	});

	it("refuses while the switch's pull request is not merged, or no render was ever asked for", async () => {
		for (const d of [
			deps({ readDesignSource: vi.fn(async () => switching()), latestSwitchPullRequest: vi.fn(async () => ({ id: PR, number: 3, state: "open" as const, mergeSha: null })) }),
			deps({ readDesignSource: vi.fn(async () => switching()), latestProposalRender: vi.fn(async () => null) }),
		]) {
			expect(await retrySync("org-a", PROJECT, d)).toEqual({ ok: false, reason: "nothing_failed" });
			expect(d.startSwitchSync).not.toHaveBeenCalled();
		}
	});
});

describe("a refused retry as the action contract's refusal", () => {
	it("is not-found for a missing project and a coded conflict otherwise, in fixed words", () => {
		expect(retryRefusalError("not_found")).toEqual(expect.objectContaining({ kind: "not-found", code: "not_found" }));
		const err = retryRefusalError("nothing_failed");
		expect(err).toEqual(expect.objectContaining({ kind: "conflict", code: "nothing_failed", message: RETRY_REFUSAL_TEXT.nothing_failed }));
	});
});
