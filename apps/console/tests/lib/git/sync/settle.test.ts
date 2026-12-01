// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G6 (#6880): a sync job that ends OFF the job-status route — refused at claim, failed by the stale
// sweep, cancelled while queued (#8417's settle paths, all through `advanceAfterLoopJobEnded`) — still
// reaches the sync, so its "Alethia sync" check does not stay in progress. Any other DESIGN_FILE job does
// not load the sync at all.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({ planPullRequestCandidate: vi.fn(), getProjectAsFormData: vi.fn() }));
vi.mock("@/lib/git/sync/sync", () => ({ advanceAfterSyncDesignFile: vi.fn(async () => ({ kind: "failed" })) }));

import { type AdvanceDeps, advanceAfterLoopJobEnded } from "@/lib/git/pr-loop/advance";
import { syncJobKey } from "@/lib/git/sync/keys";
import { advanceAfterSyncDesignFile } from "@/lib/git/sync/sync";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const MERGE = "c".repeat(40);

/** Advance deps whose loop context is gone: the PR loop's own handling does nothing. */
function deps(): AdvanceDeps {
	return {
		loadLoopContext: vi.fn(async () => null),
		planRowHead: vi.fn(async () => null),
		planRowsForHead: vi.fn(async () => []),
		createPlanRows: vi.fn(async () => []),
		setPlanRowStatus: vi.fn(async () => {}),
		recordCheckRun: vi.fn(async () => {}),
		designFileJobFor: vi.fn(async () => null),
		loadApp: vi.fn(async () => null),
		host: vi.fn(async () => null),
		loopActor: vi.fn(async () => null),
		planCandidate: vi.fn(async () => ({ queued: false as const, reason: "not_in_file" as const })),
		designRevisionOf: vi.fn(async () => null),
	};
}

describe("a sync job settled off the status route", () => {
	it("reaches the sync when it fails or is cancelled", async () => {
		const job = { job_type: "DESIGN_FILE" as const, idempotency_key: syncJobKey(PR, MERGE), execution_metadata: null };
		await advanceAfterLoopJobEnded(job, "FAILED", deps());
		await advanceAfterLoopJobEnded(job, "CANCELLED", deps());
		expect(advanceAfterSyncDesignFile).toHaveBeenNthCalledWith(1, job, "FAILED");
		expect(advanceAfterSyncDesignFile).toHaveBeenNthCalledWith(2, job, "CANCELLED");
	});

	it("leaves the sync out for any other DESIGN_FILE job", async () => {
		vi.mocked(advanceAfterSyncDesignFile).mockClear();
		await advanceAfterLoopJobEnded(
			{ job_type: "DESIGN_FILE", idempotency_key: `git-pr-design:${PR}:${"a".repeat(40)}`, execution_metadata: null },
			"FAILED",
			deps(),
		);
		expect(advanceAfterSyncDesignFile).not.toHaveBeenCalled();
	});
});
