// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8143: what a lapsed organization's runner may claim is decided in ONE place, claim_next_job
// (programmables.sql, lapsed_claim_verdict). The route used to refuse every claim of a lapsed gift's
// own runner before asking the database (#8089), which left a customer unable to tear down or plan.
// These pin the route's half of the rule:
//   · it always asks claim_next_job, whatever the runner and whatever the org's plan;
//   · a row claim_next_job FAILED (a job only this runner could run, refused past the wind-down) is
//     finished as a failure (recordJobFailed, with the reason the row carries) and the runner gets no job;
//   · a row it CLAIMED is served as before.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	job: null as Record<string, unknown> | null,
	execute: vi.fn(),
	recordJobFailed: vi.fn(),
}));

vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: async () => ({ runnerId: "runner-1", tokenHash: "hash", error: null }),
}));
vi.mock("@/lib/runners/snapshot-sig", () => ({ verifySnapshot: () => true }));
vi.mock("@/lib/connectors/health", () => ({ markFailed: vi.fn() }));
vi.mock("@/lib/observability/metrics", () => ({ recordClaimLatency: vi.fn() }));
vi.mock("@/lib/observability/trace", () => ({ markJobSpan: vi.fn() }));
vi.mock("@/lib/crypto/secrets", () => ({ decryptSecret: vi.fn() }));
vi.mock("@/lib/jobs/job-failed", () => ({ recordJobFailed: h.recordJobFailed }));
vi.mock("@/lib/runners/lifecycle-token", () => ({
	issueLifecycleRunnerToken: async () => ({ kind: "none" }),
	snapshotWithRunnerToken: (s: unknown) => s,
}));
vi.mock("@/lib/observability/log", () => {
	const l = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
	return { log: l };
});
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		execute: h.execute,
		// The runner row first, then the claimed job's re-read.
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => (h.job === null ? [{ cloud_identity_id: null }] : [h.job]),
				}),
			}),
		}),
	}),
}));

import { POST } from "@/app/api/jobs/claim/route";

/** Claims as runner-1 and answers the parsed body. */
async function claim(): Promise<unknown> {
	const res = await POST(new Request("https://c.test/api/jobs/claim", { method: "POST" }));
	return res.json();
}

/** A job row as the re-read after the claim answers it. */
function jobRow(status: string, error_message: string | null): Record<string, unknown> {
	return {
		id: "job-1",
		org_id: "org-1",
		user_id: "user-1",
		job_type: "DEPLOY",
		status,
		error_message,
		provider: "hetzner",
		created_at: new Date(),
		traceparent: null,
		config_snapshot: {},
		config_snapshot_sig: null,
		cloud_identity_id: null,
	};
}

const REASON = "Your gift ended on 12 Nov 2026. Restore Pro to deploy on your own runners; you can still plan and tear down.";

beforeEach(() => {
	h.job = null;
	h.execute.mockReset();
	h.recordJobFailed.mockReset();
	h.execute.mockResolvedValue([]);
});

describe("POST /api/jobs/claim and a lapsed organization", () => {
	it("always asks claim_next_job: the route itself refuses no claim", async () => {
		expect(await claim()).toEqual({ job: null });
		expect(h.execute).toHaveBeenCalledTimes(1);
	});

	it("finishes a job claim_next_job refused as a failure, with its reason, and hands the runner no job", async () => {
		h.execute.mockResolvedValue([{ id: "job-1" }]);
		h.job = jobRow("FAILED", REASON);
		expect(await claim()).toEqual({ job: null });
		expect(h.recordJobFailed).toHaveBeenCalledTimes(1);
		const [, jobId, , reason] = h.recordJobFailed.mock.calls[0];
		expect(jobId).toBe("job-1");
		expect(reason).toBe(REASON);
	});

	it("serves a job claim_next_job claimed, and records no failure", async () => {
		h.execute.mockResolvedValue([{ id: "job-1" }]);
		h.job = jobRow("CLAIMED", null);
		const body = await claim();
		expect(body).toMatchObject({ job: { id: "job-1", status: "CLAIMED" } });
		expect(h.recordJobFailed).not.toHaveBeenCalled();
	});
});
