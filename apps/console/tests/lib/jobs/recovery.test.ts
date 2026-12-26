// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Stale-job recovery + offline-runner sweep loop (lib/jobs/recovery.ts). It's a setInterval host,
// so we capture the registered tick via a stubbed setInterval and invoke it directly — asserting
// the idempotency/DB-URL guards and the sweep→alert fan-out (one alert per swept runner, skipping
// runners with no org). The SQL bodies themselves are Postgres functions (integration territory).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/runner-alerts", () => ({
	raiseRunnersOffline: vi.fn(async () => 0),
	resolveRunnersBack: vi.fn(async () => 0),
}));
vi.mock("@/lib/db/env-status", () => ({ transitionEnv: vi.fn().mockResolvedValue(undefined) }));
const settleLoopJobById = vi.fn(async (_jobId: string, _status: string) => ({ pullRequestPlan: false }));
vi.mock("@/lib/git/pr-loop/job-ended", () => ({
	settleLoopJobById: (jobId: string, status: string) => settleLoopJobById(jobId, status),
}));

const settleGitHubDeploymentById = vi.fn(async (_jobId: string, _status: string) => ({ kind: "ignored" }));
vi.mock("@/lib/git/deployments/record", () => ({
	settleGitHubDeploymentById: (jobId: string, status: string) => settleGitHubDeploymentById(jobId, status),
}));

const settlePromotionForJob = vi.fn(async (_jobId: string, _outcome: string, _db: unknown) => true);
vi.mock("@/lib/promotions/settle", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/promotions/settle")>();
	return {
		...actual,
		settlePromotionForJob: (jobId: string, outcome: string, db: unknown) => settlePromotionForJob(jobId, outcome, db),
	};
});

import { recoverStaleJobs, startStaleJobRecovery } from "@/lib/jobs/recovery";
import { transitionEnv } from "@/lib/db/env-status";
import { getServiceDb } from "@/lib/db";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { raiseRunnersOffline, resolveRunnersBack } from "@/lib/alerts/runner-alerts";

const G = globalThis as unknown as { __alethiaJobRecovery?: unknown };
const ORIGINAL_URL = process.env.ALETHIA_DATABASE_URL;

/** Replace setInterval so we can capture the tick callback without real timers. */
let tick: (() => void) | null;
let intervalCalls: number;
beforeEach(() => {
	vi.clearAllMocks();
	delete G.__alethiaJobRecovery; // reset the module's idempotency latch
	process.env.ALETHIA_DATABASE_URL = "postgres://x";
	tick = null;
	intervalCalls = 0;
	vi.stubGlobal("setInterval", (fn: () => void) => {
		intervalCalls++;
		tick = fn;
		return 1 as unknown as ReturnType<typeof setInterval>;
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	if (ORIGINAL_URL === undefined) delete process.env.ALETHIA_DATABASE_URL;
	else process.env.ALETHIA_DATABASE_URL = ORIGINAL_URL;
});

describe("startStaleJobRecovery — guards", () => {
	it("registers exactly one interval and is idempotent across calls", () => {
		startStaleJobRecovery();
		startStaleJobRecovery();
		expect(intervalCalls).toBe(1);
	});

	it("does nothing without a database URL configured", () => {
		delete process.env.ALETHIA_DATABASE_URL;
		startStaleJobRecovery();
		expect(intervalCalls).toBe(0);
	});
});

describe("startStaleJobRecovery — tick body", () => {
	it("runs the recovery SQL and hands the swept runners to the offline alert", async () => {
		const execute = vi
			.fn()
			// recover / gc-pending resolve to nothing; sweep resolves rows.
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{ runner_id: "r1", org_id: "o1", runner_name: "alpha" },
				{ runner_id: "r2", org_id: null, runner_name: "orphan" }, // skipped (no org)
			]);
		vi.mocked(getServiceDb).mockReturnValue({ execute } as never);

		startStaleJobRecovery();
		expect(tick).toBeTypeOf("function");
		tick!();
		await new Promise((r) => setTimeout(r, 0)); // flush the void promises

		expect(execute).toHaveBeenCalledTimes(3); // recover + gc + sweep (connection tests are server-side now)
		// The swept runners go to "Runner offline" (lib/alerts/runner-alerts.ts, which keeps the
		// self-hosted, org-bearing ones), and the runners heard from again are resolved after.
		expect(raiseRunnersOffline).toHaveBeenCalledWith(expect.anything(), [
			{ runner_id: "r1", org_id: "o1", runner_name: "alpha" },
			{ runner_id: "r2", org_id: null, runner_name: "orphan" },
		]);
		expect(resolveRunnersBack).toHaveBeenCalledTimes(1);
	});
});

describe("recoverStaleJobs — terminal rows (#5162)", () => {
	it("fails each terminal job's env and names WHICH rule fired in the alert", async () => {
		const execute = vi.fn().mockResolvedValueOnce([
			{ job_id: "j-apply", job_type: "DEPLOY", environment_id: "e1", org_id: "o1", project_id: "p1", reason: "apply_started" },
			{ job_id: "j-cap", job_type: "PLAN", environment_id: null, org_id: "o1", project_id: null, reason: "max_attempts" },
		]);
		await recoverStaleJobs({ execute } as never);

		expect(transitionEnv).toHaveBeenCalledTimes(1); // only the row with an environment
		expect(transitionEnv).toHaveBeenCalledWith(expect.anything(), "e1", "deployFailed", "j-apply", {
			orgId: "o1",
			projectId: "p1",
		});
		const summaries = vi.mocked(emitAlertEventSafe).mock.calls.map((c) => [c[2]?.job_id, c[2]?.summary]);
		expect(summaries).toEqual([
			["j-apply", expect.stringMatching(/not retried/)],
			["j-cap", expect.stringMatching(/max attempts/)],
		]);
	});
});

describe("recoverStaleJobs — pull-request loop jobs (#8417)", () => {
	it("settles a failed loop job's check, and leaves a candidate PLAN's environment alone", async () => {
		settleLoopJobById.mockImplementation(async (jobId) => ({ pullRequestPlan: jobId === "j-candidate" }));
		const execute = vi.fn().mockResolvedValueOnce([
			{ job_id: "j-candidate", job_type: "PLAN", environment_id: "e1", org_id: "o1", project_id: "p1", reason: "max_attempts" },
			{ job_id: "j-design", job_type: "DESIGN_FILE", environment_id: null, org_id: "o1", project_id: "p1", reason: "max_attempts" },
			{ job_id: "j-plan", job_type: "PLAN", environment_id: "e2", org_id: "o1", project_id: "p1", reason: "max_attempts" },
			{ job_id: "j-deploy", job_type: "DEPLOY", environment_id: "e3", org_id: "o1", project_id: "p1", reason: "max_attempts" },
		]);
		await recoverStaleJobs({ execute } as never);

		expect(settleLoopJobById.mock.calls).toEqual([
			["j-candidate", "FAILED"],
			["j-design", "FAILED"],
			["j-plan", "FAILED"],
		]);
		// The candidate's environment is not the plan's; an ordinary PLAN and a DEPLOY still move theirs.
		expect(vi.mocked(transitionEnv).mock.calls.map((c) => c[1])).toEqual(["e2", "e3"]);
	});
});

describe("recoverStaleJobs — GitHub Deployments (GIT-G12)", () => {
	it("settles a failed DEPLOY's Deployment, and only a DEPLOY's", async () => {
		const execute = vi.fn().mockResolvedValueOnce([
			{ job_id: "j-deploy", job_type: "DEPLOY", environment_id: "e1", org_id: "o1", project_id: "p1", reason: "apply_started" },
			{ job_id: "j-plan", job_type: "PLAN", environment_id: "e2", org_id: "o1", project_id: "p1", reason: "max_attempts" },
		]);
		await recoverStaleJobs({ execute } as never);
		expect(settleGitHubDeploymentById.mock.calls).toEqual([["j-deploy", "FAILED"]]);
	});

	it("a settle that throws does not stop the environment's own transition", async () => {
		settleGitHubDeploymentById.mockRejectedValueOnce(new Error("boom"));
		const execute = vi.fn().mockResolvedValueOnce([
			{ job_id: "j-deploy", job_type: "DEPLOY", environment_id: "e1", org_id: "o1", project_id: "p1", reason: "max_attempts" },
		]);
		await recoverStaleJobs({ execute } as never);
		expect(vi.mocked(transitionEnv).mock.calls.map((c) => c[1])).toEqual(["e1"]);
	});
});

describe("recoverStaleJobs — the promotion a failed PLAN or DEPLOY backs (#9492)", () => {
	it("fails the promotion of an ordinary PLAN or DEPLOY, never a candidate PLAN's or another type's", async () => {
		settlePromotionForJob.mockClear();
		settleLoopJobById.mockImplementation(async (jobId) => ({ pullRequestPlan: jobId === "j-candidate" }));
		const db = {
			execute: vi.fn().mockResolvedValueOnce([
				{ job_id: "j-candidate", job_type: "PLAN", environment_id: "e1", org_id: "o1", project_id: "p1", reason: "max_attempts" },
				{ job_id: "j-plan", job_type: "PLAN", environment_id: "e2", org_id: "o1", project_id: "p1", reason: "max_attempts" },
				{ job_id: "j-deploy", job_type: "DEPLOY", environment_id: "e3", org_id: "o1", project_id: "p1", reason: "apply_started" },
				{ job_id: "j-destroy", job_type: "DESTROY", environment_id: "e4", org_id: "o1", project_id: "p1", reason: "max_attempts" },
			]),
		};
		await recoverStaleJobs(db as never);
		expect(settlePromotionForJob.mock.calls).toEqual([
			["j-plan", "FAILED", db],
			["j-deploy", "FAILED", db],
		]);
	});

	it("a settlement that throws does not stop the environment's own transition", async () => {
		settlePromotionForJob.mockRejectedValueOnce(new Error("boom"));
		settleLoopJobById.mockImplementation(async () => ({ pullRequestPlan: false }));
		vi.mocked(transitionEnv).mockClear();
		const execute = vi.fn().mockResolvedValueOnce([
			{ job_id: "j-deploy", job_type: "DEPLOY", environment_id: "e1", org_id: "o1", project_id: "p1", reason: "max_attempts" },
		]);
		await recoverStaleJobs({ execute } as never);
		expect(vi.mocked(transitionEnv).mock.calls.map((c) => c[1])).toEqual(["e1"]);
	});
});
