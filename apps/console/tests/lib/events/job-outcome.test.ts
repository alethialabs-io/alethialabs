// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10688 (GP-X-11, DECISIONS A-33): how a job ended is a SYSTEM row, written by the job-status route
// after the job is terminal. What is held here:
//   · the outcome event per job type and status (and the ones that record nothing);
//   · everything in the row comes from the job row — org, project, environment, job, approval;
//   · once per (job, outcome): a retried post finds the row and writes nothing, under an advisory lock;
//   · a finished plan carries its digest and cost change (references and numbers, never plan output);
//   · a lost write is counted (path "system") and never thrown into the runner's report.

import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	existing: [] as { id: number }[],
	executed: [] as unknown[],
	inserted: [] as Record<string, unknown>[],
	selectWhere: [] as unknown[],
	failTransaction: false,
	lost: vi.fn(),
}));
vi.mock("server-only", () => ({}));
// The lost-write reporter stays REAL; only its three outlets are spies.
vi.mock("@/lib/observability/metrics", () => ({ recordActivityWriteLost: h.lost }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/db", () => {
	const tx = {
		execute: async (q: unknown) => {
			h.executed.push(q);
		},
		select: () => ({
			from: () => ({
				where: (w: unknown) => {
					h.selectWhere.push(w);
					return { limit: async () => h.existing };
				},
			}),
		}),
		insert: () => ({
			values: async (v: Record<string, unknown>) => {
				h.inserted.push(v);
			},
		}),
	};
	return {
		getServiceDb: () => ({
			transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
				if (h.failTransaction) throw new Error("db down");
				return fn(tx);
			},
		}),
	};
});

import { outcomeDetailsOf, outcomeEventOf, recordJobOutcome, type JobOutcomeRow } from "@/lib/events/job-outcome";

const dialect = new PgDialect();
const JOB: JobOutcomeRow = {
	id: "job-1",
	job_type: "DEPLOY",
	org_id: "org-1",
	project_id: "proj-1",
	environment_id: "env-1",
	approval_id: "appr-1",
	execution_metadata: null,
};

beforeEach(() => {
	vi.clearAllMocks();
	h.existing = [];
	h.executed = [];
	h.inserted = [];
	h.selectWhere = [];
	h.failTransaction = false;
});

describe("outcomeEventOf", () => {
	it.each([
		["PLAN", "SUCCESS", null, "plan.succeeded"],
		["PLAN", "FAILED", null, "plan.failed"],
		["PLAN", "CANCELLED", null, "plan.cancelled"],
		["DEPLOY", "SUCCESS", null, "deploy.succeeded"],
		["DEPLOY", "FAILED", null, "deploy.failed"],
		["DEPLOY", "CANCELLED", null, "deploy.cancelled"],
		["BUILD", "SUCCESS", null, null],
		["BUILD", "FAILED", null, "deploy.failed"],
		["BUILD", "CANCELLED", null, "deploy.cancelled"],
		["DESTROY", "SUCCESS", null, "environment.destroyed"],
		["DESTROY", "FAILED", null, "environment.destroy_failed"],
		["DESTROY", "CANCELLED", null, "environment.destroy_cancelled"],
		["DETECT_DRIFT", "SUCCESS", true, "drift.checked"],
		["DETECT_DRIFT", "SUCCESS", false, "drift.found"],
		["DETECT_DRIFT", "SUCCESS", null, null],
		["DETECT_DRIFT", "FAILED", null, "drift.failed"],
		["PROBE", "SUCCESS", null, null],
		["ANALYZE_REPO", "FAILED", null, null],
	] as const)("%s ending %s (in sync: %s) records %s", (type, status, inSync, event) => {
		expect(outcomeEventOf(type, status, inSync)).toBe(event);
	});
});

describe("outcomeDetailsOf", () => {
	it("a finished plan carries its digest and the monthly cost change, never plan output", () => {
		const d = outcomeDetailsOf("plan.succeeded", "a".repeat(64), { totalMonthlyCost: "12", pastTotalMonthlyCost: "10", diffTotalMonthlyCost: "2" });
		expect(d).toMatchObject({ kind: "plan", plan_sha256: "a".repeat(64) });
		expect(Object.keys(d ?? {}).sort()).toEqual(["cost_delta_monthly", "kind", "plan_sha256"]);
	});

	it("every other outcome carries nothing", () => {
		expect(outcomeDetailsOf("deploy.succeeded", "a".repeat(64), null)).toBeNull();
		expect(outcomeDetailsOf("plan.succeeded", null, null)).toBeNull();
	});
});

describe("recordJobOutcome", () => {
	it("writes one system row from the job row: org, project, environment, job and approval", async () => {
		await expect(recordJobOutcome(JOB, "SUCCESS", null)).resolves.toBe("deploy.succeeded");
		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0]).toMatchObject({
			org_id: "org-1",
			action: "deploy.succeeded",
			event: "deploy.succeeded",
			actor_kind: "system",
			via: "runner",
			resource_type: "project",
			resource_id: "proj-1",
			project_id: "proj-1",
			environment_id: "env-1",
			job_id: "job-1",
			approval_id: "appr-1",
		});
	});

	it("takes the (job, event) advisory lock before it looks, and looks in the job's org and environment", async () => {
		await recordJobOutcome(JOB, "FAILED", null);
		expect(h.executed).toHaveLength(1);
		const lock = h.executed[0];
		if (!(lock instanceof SQL)) throw new Error("no lock statement");
		const q = dialect.sqlToQuery(lock);
		expect(q.sql).toContain("pg_advisory_xact_lock");
		expect(q.params).toContain("activity-outcome:job-1:deploy.failed");
		const where = h.selectWhere[0];
		if (!(where instanceof SQL)) throw new Error("no lookup");
		expect(dialect.sqlToQuery(where).params).toEqual(expect.arrayContaining(["org-1", "env-1", "job-1", "deploy.failed"]));
	});

	it("a retried post finds the row and writes nothing (idempotent per job and outcome)", async () => {
		h.existing = [{ id: 7 }];
		await expect(recordJobOutcome(JOB, "SUCCESS", null)).resolves.toBeNull();
		expect(h.inserted).toHaveLength(0);
	});

	it("a finished plan records its digest", async () => {
		await recordJobOutcome({ ...JOB, job_type: "PLAN", approval_id: null }, "SUCCESS", "b".repeat(64));
		expect(h.inserted[0]).toMatchObject({ event: "plan.succeeded", details: expect.objectContaining({ kind: "plan", plan_sha256: "b".repeat(64) }) });
	});

	it("a drift check records its posture", async () => {
		await recordJobOutcome({ ...JOB, job_type: "DETECT_DRIFT", execution_metadata: { drift_posture: { in_sync: false } } }, "SUCCESS", null);
		expect(h.inserted[0]).toMatchObject({ event: "drift.found" });
	});

	it("writes nothing for a job with no org or environment, or a type that records none", async () => {
		await expect(recordJobOutcome({ ...JOB, environment_id: null }, "SUCCESS", null)).resolves.toBeNull();
		await expect(recordJobOutcome({ ...JOB, org_id: null }, "SUCCESS", null)).resolves.toBeNull();
		await expect(recordJobOutcome({ ...JOB, job_type: "PROBE" }, "SUCCESS", null)).resolves.toBeNull();
		expect(h.executed).toHaveLength(0);
	});

	it("a lost write is counted on the system path and never thrown into the runner's report", async () => {
		h.failTransaction = true;
		await expect(recordJobOutcome(JOB, "SUCCESS", null)).resolves.toBeNull();
		expect(h.lost).toHaveBeenCalledWith("system");
	});
});
