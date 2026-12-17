// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE CANCEL (#6121, lib/jobs/cancel.ts) the console and the CLI share. Over a stubbed database
// and PDP: the read goes through the caller's predicate, the target's permission is enforced before
// anything is written, the flip is conditional on a cancellable status and stamps completed_at, a
// job that finished between the read and the write is NOT rewritten, and the runner is signalled
// from what the flip actually changed — not from the status read before it.

import { is, SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const enforce = vi.fn();
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ enforce }) }));
const notifyRunnerCancel = vi.fn(async (_runnerId: string, _jobId: string) => undefined);
vi.mock("@/lib/runners/cancel-signal", () => ({
	notifyRunnerCancel: (runnerId: string, jobId: string) => notifyRunnerCancel(runnerId, jobId),
}));

const settleLoopJobById = vi.fn(async (_jobId: string, _status: string) => ({ pullRequestPlan: true }));
vi.mock("@/lib/git/pr-loop/job-ended", () => ({
	settleLoopJobById: (jobId: string, status: string) => settleLoopJobById(jobId, status),
}));

const settleGitHubDeploymentById = vi.fn(async (_jobId: string, _status: string) => ({ kind: "ignored" }));
vi.mock("@/lib/git/deployments/record", () => ({
	settleGitHubDeploymentById: (jobId: string, status: string) => settleGitHubDeploymentById(jobId, status),
}));

const settlePromotionForJob = vi.fn(async (_jobId: string, _outcome: string) => true);
vi.mock("@/lib/promotions/settle", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/promotions/settle")>();
	return { ...actual, settlePromotionForJob: (jobId: string, outcome: string) => settlePromotionForJob(jobId, outcome) };
});

vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
const settleEnvForCancelledJob = vi.fn(async (_db: unknown, _jobId: string, _end: string) => true);
vi.mock("@/lib/jobs/settle-env", () => ({
	settleEnvForCancelledJob: (db: unknown, jobId: string, end: string) => settleEnvForCancelledJob(db, jobId, end),
}));

import { ForbiddenError } from "@/lib/authz/types";
import { cancelJobAs } from "@/lib/jobs/cancel";

const ACTOR = { userId: "u-1", orgId: "o-1" };
const JOB = "job-1";
const dialect = new PgDialect();
const SCOPE = sql.raw("caller_scope");

/** A fake database: reads answer `reads` in order, the update answers `flipped`; records writes. */
function fakeDb(reads: unknown[][], flipped: unknown[]) {
	const writes: { set: unknown; where: unknown }[] = [];
	const readWheres: unknown[] = [];
	let r = 0;
	const tx = {
		select: () => ({
			from: () => ({
				where: (w: unknown) => {
					readWheres.push(w);
					return { limit: async () => reads[r++] ?? [] };
				},
			}),
		}),
		update: () => ({
			set: (set: unknown) => ({
				where: (where: unknown) => ({
					returning: async () => {
						writes.push({ set, where });
						return flipped;
					},
				}),
			}),
		}),
	};
	// The real `run` hands a transaction; the fake hands the stub, which is all the code touches.
	const run = <T,>(work: (t: never) => Promise<T>) => work(tx as never);
	return { run, writes, readWheres };
}

/** The SQL text of a recorded predicate. */
const text = (w: unknown) => (is(w, SQL) ? dialect.sqlToQuery(w).sql : "");

beforeEach(() => {
	enforce.mockReset();
	notifyRunnerCancel.mockClear();
	settleLoopJobById.mockClear();
	settleGitHubDeploymentById.mockClear();
	settlePromotionForJob.mockClear();
	settleEnvForCancelledJob.mockClear();
});

describe("cancelJobAs", () => {
	it("reads through the caller's scope and answers not-found when the job is outside it", async () => {
		const db = fakeDb([[]], []);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "not-found" });
		expect(text(db.readWheres[0])).toContain("caller_scope");
		expect(db.writes).toEqual([]);
	});

	it("enforces the project operation's permission before writing", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, db.run);
		expect(enforce).toHaveBeenCalledWith(ACTOR, "deploy", { type: "project", id: "p-1" });
	});

	it("a runner's lifecycle job takes the runner's permission, not the org's job permission", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "DESTROY_RUNNER", project_id: null, environment_id: null, config_snapshot: { runner_id: "r-1" } }]], [{ runner_id: null }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, db.run);
		expect(enforce).toHaveBeenCalledWith(ACTOR, "destroy", { type: "runner", id: "r-1" });
	});

	it("a runner job whose runner cannot be named is not cancelled under the org permission alone", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "UPDATE_RUNNER", project_id: null, environment_id: null, config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "no-target" });
		expect(db.writes).toEqual([]);
	});

	it("a refused permission writes nothing", async () => {
		enforce.mockRejectedValueOnce(new ForbiddenError("deploy", { type: "project", id: "p-1" }));
		const db = fakeDb([[{ status: "QUEUED", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		await expect(cancelJobAs(ACTOR, JOB, SCOPE, db.run)).rejects.toBeInstanceOf(ForbiddenError);
		expect(db.writes).toEqual([]);
	});

	it("flips only from a cancellable status, inside the caller's scope, and stamps completed_at", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "AUDIT", project_id: null, environment_id: null, config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "cancelled", signalled: false });
		const [write] = db.writes;
		expect(write?.set).toMatchObject({ status: "CANCELLED", error_message: "Cancelled by user", completed_at: expect.any(Date) });
		expect(text(write?.where)).toContain('"jobs"."status" in');
		expect(text(write?.where)).toContain("caller_scope");
	});

	it("THE RACE: a job that finished between the read and the write is not rewritten, and nothing is signalled", async () => {
		// Read as PROCESSING on a runner; by the write it is SUCCESS, so the conditional flip matches nothing.
		const db = fakeDb(
			[
				[{ status: "PROCESSING", job_type: "AUDIT", project_id: null, environment_id: null, config_snapshot: {} }],
				[{ status: "SUCCESS" }],
			],
			[],
		);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "not-cancellable", status: "SUCCESS" });
		expect(notifyRunnerCancel).not.toHaveBeenCalled();
	});

	it("THE OTHER RACE: a job read as QUEUED but claimed before the flip IS signalled — from what the flip changed", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "AUDIT", project_id: null, environment_id: null, config_snapshot: {} }]], [{ runner_id: "runner-7" }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "cancelled", signalled: true });
		expect(notifyRunnerCancel).toHaveBeenCalledWith("runner-7", JOB);
	});

	it("a failed signal never fails the cancel", async () => {
		notifyRunnerCancel.mockRejectedValueOnce(new Error("unreachable"));
		const db = fakeDb([[{ status: "PROCESSING", job_type: "AUDIT", project_id: null, environment_id: null, config_snapshot: {} }]], [{ runner_id: "runner-7" }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "cancelled", signalled: true });
	});
});

describe("cancelJobAs — a pull-request loop job (#8417)", () => {
	it("settles the check of a loop job cancelled while queued, which no runner will report", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "DESIGN_FILE", project_id: "p-1", environment_id: null, config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "cancelled", signalled: false });
		expect(settleLoopJobById).toHaveBeenCalledWith(JOB, "CANCELLED");
	});

	it("leaves a claimed one to the runner's own CANCELLED post, and ignores other job types", async () => {
		const claimed = fakeDb([[{ status: "PROCESSING", job_type: "DESIGN_FILE", project_id: "p-1", environment_id: null, config_snapshot: {} }]], [{ runner_id: "runner-7" }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, claimed.run);
		const other = fakeDb([[{ status: "QUEUED", job_type: "AUDIT", project_id: null, environment_id: null, config_snapshot: {} }]], [{ runner_id: null }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, other.run);
		expect(settleLoopJobById).not.toHaveBeenCalled();
	});
});

describe("cancelJobAs — a DEPLOY's GitHub Deployment (GIT-G12)", () => {
	it("settles the Deployment of a DEPLOY cancelled while queued, which no runner will report", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "cancelled", signalled: false });
		expect(settleGitHubDeploymentById).toHaveBeenCalledWith(JOB, "CANCELLED");
	});

	it("leaves a claimed DEPLOY to the runner's own CANCELLED post, and a settle that throws never fails the cancel", async () => {
		const claimed = fakeDb([[{ status: "PROCESSING", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: "runner-7" }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, claimed.run);
		expect(settleGitHubDeploymentById).not.toHaveBeenCalled();
		settleGitHubDeploymentById.mockRejectedValueOnce(new Error("boom"));
		const queued = fakeDb([[{ status: "QUEUED", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, queued.run)).toEqual({ kind: "cancelled", signalled: false });
	});
});

describe("cancelJobAs — the promotion a PLAN or DEPLOY backs (#9492)", () => {
	it.each([
		["QUEUED", "PLAN", null],
		["PROCESSING", "DEPLOY", "runner-7"],
	] as const)("settles it CANCELLED for a %s %s, whether or not a runner held the job", async (status, job_type, runner_id) => {
		const db = fakeDb([[{ status, job_type, project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, db.run);
		expect(settlePromotionForJob).toHaveBeenCalledWith(JOB, "CANCELLED");
	});

	it("settles nothing when the flip changed nothing, or for a job a promotion never waits on", async () => {
		const finished = fakeDb(
			[[{ status: "PROCESSING", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }], [{ status: "SUCCESS" }]],
			[],
		);
		await cancelJobAs(ACTOR, JOB, SCOPE, finished.run);
		const destroy = fakeDb([[{ status: "QUEUED", job_type: "DESTROY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, destroy.run);
		expect(settlePromotionForJob).not.toHaveBeenCalled();
	});

	it("a settlement that throws never fails the cancel", async () => {
		settlePromotionForJob.mockRejectedValueOnce(new Error("boom"));
		const db = fakeDb([[{ status: "QUEUED", job_type: "PLAN", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, db.run)).toEqual({ kind: "cancelled", signalled: false });
	});
});

describe("cancelJobAs — the environment of a cancelled job (#9519)", () => {
	it("settles the environment of a job no runner held, which nothing else will report", async () => {
		const db = fakeDb([[{ status: "QUEUED", job_type: "PLAN", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, db.run);
		expect(settleEnvForCancelledJob).toHaveBeenCalledWith(expect.anything(), JOB, "unclaimed");
	});

	it("leaves a claimed job's environment to its runner's CANCELLED report, and a throw never fails the cancel", async () => {
		const claimed = fakeDb([[{ status: "PROCESSING", job_type: "DEPLOY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: "runner-7" }]);
		await cancelJobAs(ACTOR, JOB, SCOPE, claimed.run);
		expect(settleEnvForCancelledJob).not.toHaveBeenCalled();
		settleEnvForCancelledJob.mockRejectedValueOnce(new Error("boom"));
		const queued = fakeDb([[{ status: "QUEUED", job_type: "DESTROY", project_id: "p-1", environment_id: "e-1", config_snapshot: {} }]], [{ runner_id: null }]);
		expect(await cancelJobAs(ACTOR, JOB, SCOPE, queued.run)).toEqual({ kind: "cancelled", signalled: false });
	});
});
