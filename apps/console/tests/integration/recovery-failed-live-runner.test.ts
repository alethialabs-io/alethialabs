// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#9468): a job recover_stale_jobs fails at the attempts cap while its runner is ALIVE.
//
// Rule (B) of recover_stale_jobs — stalled-but-alive — fires only for a runner that is heartbeating, so
// at the cap the runner holding the job is alive by construction, and the fail keeps its runner_id. The
// runner was never told: its status posts were answered 200 {applied:false}, which does not stop it,
// and the heartbeat's stop list held only CANCELLED jobs. It could carry on to `tofu apply` and post
// SUCCESS, which was recorded as a late report with no orphan risk, so the resources it created were
// recorded nowhere. Against real Postgres, the real heartbeat and status routes and the real
// recoverStaleJobs:
//
//   · the recovery-failed job is in the runner's heartbeat stop list (`cancelled_job_ids`), and only
//     that runner's;
//   · its late SUCCESS, its late FAILED (not a same-status re-post: the runner did not write that
//     FAILED) and its late apply-started report each leave the job FAILED with recovery's error
//     message, and flag orphan_risk — so the environment reads as possibly holding resources;
//   · controls: a job its runner FAILED itself is not in the stop list and its FAILED re-post still
//     applies; a job requeued below the cap is not in it either.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeIfDb, defaultIfFirst } from "./db";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));

import { PUT as statusPut } from "@/app/api/jobs/[id]/status/route";
import { POST as heartbeatPost } from "@/app/api/runners/heartbeat/route";
import { getServiceDb } from "@/lib/db";
import { readEnvFootprint } from "@/lib/db/env-status";
import { jobs, projectEnvironments, projects, runners } from "@/lib/db/schema";
import { recoverStaleJobs } from "@/lib/jobs/recovery";
import { hashRunnerToken } from "@/lib/runners/auth";

const USER = randomUUID();
const ORG = randomUUID();

/** The heartbeat route's answer. */
const HeartbeatBody = z.object({ success: z.literal(true), cancelled_job_ids: z.array(z.string()) });
/** The status route's answer. */
const StatusBody = z.object({ success: z.literal(true), applied: z.boolean().optional() });

interface SeededRunner {
	id: string;
	token: string;
}

describeIfDb("a job recovery FAILS at the cap under a live runner (#9468)", () => {
	let projectId = "";
	let runner: SeededRunner;
	let other: SeededRunner;
	let seededJobs: string[] = [];
	let seededEnvs: string[] = [];

	/** A runner with a known token, OFFLINE until it heartbeats through the real route. */
	async function seedRunner(name: string): Promise<SeededRunner> {
		const token = `it-recovery-failed-${randomUUID()}`;
		const [r] = await getServiceDb()
			.insert(runners)
			.values({ name: `${name}-${token.slice(-8)}`, operator: "managed", token_hash: hashRunnerToken(token), status: "OFFLINE" })
			.returning({ id: runners.id });
		return { id: r.id, token };
	}

	/** The runner's authentication headers. */
	function headers(r: SeededRunner): Record<string, string> {
		return { "X-Runner-ID": r.id, "X-Runner-Token": r.token, "Content-Type": "application/json" };
	}

	/** Heartbeats as `r` through the real route and returns the jobs it is told to stop. */
	async function heartbeat(r: SeededRunner): Promise<string[]> {
		const res = await heartbeatPost(
			new Request("https://console.local/api/runners/heartbeat", { method: "POST", headers: headers(r), body: JSON.stringify({}) }),
		);
		expect(res.status).toBe(200);
		return HeartbeatBody.parse(await res.json()).cancelled_job_ids;
	}

	/** Posts a status report as `r` through the real status route. */
	async function report(r: SeededRunner, jobId: string, body: Record<string, unknown>) {
		const res = await statusPut(
			new Request(`https://console.local/api/jobs/${jobId}/status`, { method: "PUT", headers: headers(r), body: JSON.stringify(body) }),
			{ params: Promise.resolve({ id: jobId }) },
		);
		return { status: res.status, body: StatusBody.parse(await res.json()) };
	}

	/** A PROVISIONING environment, as a DEPLOY in flight leaves it. */
	async function seedEnv(name: string): Promise<string> {
		const [e] = await getServiceDb()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: USER, name, status: "PROVISIONING", is_default: defaultIfFirst(projectId) })
			.returning({ id: projectEnvironments.id });
		seededEnvs.push(e.id);
		return e.id;
	}

	/**
	 * A DEPLOY `holder` is running and has stalled: claimed 2 minutes ago (so the dead-runner rule is
	 * off), no progress for 40 (so the stalled-but-alive rule fires), after `attempts` recoveries.
	 */
	async function seedStalledJob(holder: SeededRunner, envId: string, attempts: number): Promise<string> {
		const id = randomUUID();
		await getServiceDb().insert(jobs).values({
			id,
			user_id: USER,
			org_id: ORG,
			project_id: projectId,
			environment_id: envId,
			job_type: "DEPLOY",
			status: "PROCESSING",
			runner_id: holder.id,
			attempts,
			max_attempts: 5,
		});
		await getServiceDb().execute(
			sql`update public.jobs set claimed_at = now() - interval '2 minutes', progress_at = now() - interval '40 minutes' where id = ${id}::uuid`,
		);
		seededJobs.push(id);
		return id;
	}

	/** The job's row, as the assertions read it. */
	async function jobRow(id: string) {
		const [row] = await getServiceDb()
			.select({
				status: jobs.status,
				runner_id: jobs.runner_id,
				error_message: jobs.error_message,
				execution_metadata: jobs.execution_metadata,
			})
			.from(jobs)
			.where(eq(jobs.id, id));
		return row;
	}

	/** Recovery fails `jobId` at the cap, as the recovery tick does, and checks it kept its runner. */
	async function failAtCap(jobId: string): Promise<void> {
		await recoverStaleJobs(getServiceDb());
		const row = await jobRow(jobId);
		expect(row.status).toBe("FAILED");
		expect(row.runner_id).toBe(runner.id);
		expect(row.error_message).toMatch(/max attempts/i);
		expect(row.execution_metadata?.recovery_failed_reason).toBe("max_attempts");
		expect(row.execution_metadata?.recovery_failed_at).toBeTruthy();
		expect(row.execution_metadata?.orphan_risk).toBeUndefined();
	}

	beforeAll(async () => {
		const [p] = await getServiceDb()
			.insert(projects)
			.values({ user_id: USER, org_id: ORG, project_name: "recovery-failed-live", region: "us-east-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		runner = await seedRunner("rf-live");
		other = await seedRunner("rf-other");
	});

	afterEach(async () => {
		const db = getServiceDb();
		if (seededJobs.length) await db.delete(jobs).where(inArray(jobs.id, seededJobs));
		if (seededEnvs.length) await db.delete(projectEnvironments).where(inArray(projectEnvironments.id, seededEnvs));
		seededJobs = [];
		seededEnvs = [];
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(projects).where(eq(projects.id, projectId));
		await db.delete(runners).where(inArray(runners.id, [runner.id, other.id]));
	});

	it("tells the live runner to stop, and its late SUCCESS flags orphan risk while the job stays FAILED", async () => {
		const envId = await seedEnv("rf-success");
		// The runner is alive: it heartbeats, and is told to stop nothing while the job is still its own.
		expect(await heartbeat(runner)).toEqual([]);
		const jobId = await seedStalledJob(runner, envId, 4);
		expect(await heartbeat(runner)).not.toContain(jobId);

		await failAtCap(jobId);
		const [env] = await getServiceDb()
			.select({ status: projectEnvironments.status })
			.from(projectEnvironments)
			.where(eq(projectEnvironments.id, envId));
		expect(env.status).toBe("FAILED");
		// Before the fix nothing reached it: its next heartbeat now names the job, and no other runner's does.
		expect(await heartbeat(runner)).toContain(jobId);
		expect(await heartbeat(other)).not.toContain(jobId);
		expect(await readEnvFootprint(getServiceDb(), envId)).toBe("none");

		// It did not stop in time: it applied and reports SUCCESS.
		const late = await report(runner, jobId, { status: "SUCCESS", execution_metadata: { cluster_name: "applied-late" } });
		expect(late).toEqual({ status: 200, body: { success: true, applied: false } });
		const row = await jobRow(jobId);
		expect(row.status).toBe("FAILED");
		expect(row.error_message).toMatch(/max attempts/i);
		expect(row.execution_metadata?.cluster_name).toBe("applied-late");
		expect(row.execution_metadata?.orphan_risk).toBe(true);
		expect(row.execution_metadata).toMatchObject({
			orphan_reason: "ran_to_completion_after_recovery_failed",
			late_report: { status: "SUCCESS" },
		});
		// The environment now shows what it may hold.
		expect(await readEnvFootprint(getServiceDb(), envId)).toBe("partial");
	});

	it("records its late FAILED as a late report, not a re-post: recovery's message stays and orphan risk is flagged", async () => {
		const envId = await seedEnv("rf-failed");
		await heartbeat(runner);
		const jobId = await seedStalledJob(runner, envId, 4);
		await failAtCap(jobId);

		const late = await report(runner, jobId, { status: "FAILED", error_message: "tofu apply: boom" });
		expect(late).toEqual({ status: 200, body: { success: true, applied: false } });
		const row = await jobRow(jobId);
		expect(row.status).toBe("FAILED");
		expect(row.error_message).toMatch(/max attempts/i);
		expect(row.execution_metadata).toMatchObject({
			orphan_risk: true,
			orphan_reason: "ran_to_completion_after_recovery_failed",
			late_report: { status: "FAILED", error_message: "tofu apply: boom" },
		});
	});

	it("flags orphan risk the moment the runner reports its apply started after the fail", async () => {
		const envId = await seedEnv("rf-apply");
		await heartbeat(runner);
		const jobId = await seedStalledJob(runner, envId, 4);
		await failAtCap(jobId);

		const late = await report(runner, jobId, { status: "PROCESSING", execution_metadata: { apply_started_at: "2026-12-16T00:00:00Z" } });
		expect(late.body.applied).toBe(false);
		const row = await jobRow(jobId);
		expect(row.status).toBe("FAILED");
		expect(row.execution_metadata).toMatchObject({
			orphan_risk: true,
			orphan_reason: "apply_started_after_recovery_failed",
			apply_started_at: "2026-12-16T00:00:00Z",
		});
		expect(await readEnvFootprint(getServiceDb(), envId)).toBe("partial");
	});

	it("controls: a job its runner failed itself, and a job requeued below the cap, are not in the stop list", async () => {
		const envId = await seedEnv("rf-controls");
		await heartbeat(runner);
		// The runner's own FAILED: not a recovery fail, so not a job to stop, and its re-post still applies.
		// Driven through update_job_status itself, so the failure's side effects stay out of this file.
		const own = await seedStalledJob(runner, envId, 0);
		await getServiceDb().execute(sql`update public.jobs set progress_at = now() where id = ${own}::uuid`);
		const ownFailed = () =>
			getServiceDb().execute<{ applied: boolean }>(
				sql`select update_job_status(${runner.id}::uuid, ${hashRunnerToken(runner.token)}, ${own}::uuid, 'FAILED', 'boom', NULL) as applied`,
			);
		expect((await ownFailed())[0].applied).toBe(true);
		expect((await ownFailed())[0].applied).toBe(true);
		expect((await jobRow(own)).execution_metadata?.orphan_risk).toBeUndefined();
		// Below the cap recovery requeues and clears the runner.
		const requeued = await seedStalledJob(runner, envId, 1);
		await recoverStaleJobs(getServiceDb());
		expect(await jobRow(requeued)).toMatchObject({ status: "QUEUED", runner_id: null });

		const stop = await heartbeat(runner);
		expect(stop).not.toContain(own);
		expect(stop).not.toContain(requeued);
	});
});
