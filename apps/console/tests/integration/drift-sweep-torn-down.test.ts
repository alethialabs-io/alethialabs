// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Beta-r3, 2026-12-21: after the environment's DESTROY succeeded, the drift sweep kept queueing a
// DETECT_DRIFT on it every 6 hours, and every one FAILED in ~16 s. The sweep chose "every environment
// with a successful DEPLOY, ever", and a torn-down environment keeps its old DEPLOY row; the
// refresh-only plan over its emptied state then trips the template's own locals
// (`control_plane_public_ips[0]` on an empty tuple, a null `network_id`). A drift check on a LIVE
// environment is unaffected: its state holds the resources those locals read.
//
// Real Postgres, because the selection is SQL (`tornDownSql`). Each case seeds an environment that
// is DUE (deployed, never checked) and asserts whether the sweep queued a check for it.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { dbNow } from "@/lib/db/now";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { jobs, projectEnvironments, projects } from "@/lib/db/schema";
import { sweepDriftSchedule } from "@/lib/drift/dispatch";
import { defaultIfFirst, describeIfDb } from "./db";

const USER = randomUUID();
const ORG = randomUUID();
const db = getServiceDb();

/** A production environment in `status`. */
async function seedEnv(projectId: string, name: string, status: ProjectStatus = "ACTIVE"): Promise<string> {
	const [e] = await db
		.insert(projectEnvironments)
		.values({
			project_id: projectId,
			user_id: USER,
			org_id: ORG,
			name,
			status,
			stage: "production",
			is_default: defaultIfFirst(projectId),
		})
		.returning({ id: projectEnvironments.id });
	return e.id;
}

/** A terminal job of `jobType` on `envId`, `minutesAgo` before the database's clock. */
async function seedJob(
	projectId: string,
	envId: string,
	jobType: "DEPLOY" | "DESTROY",
	status: "SUCCESS" | "FAILED",
	at: Date,
	minutesAgo: number,
): Promise<void> {
	await db.insert(jobs).values({
		user_id: USER,
		org_id: ORG,
		project_id: projectId,
		environment_id: envId,
		job_type: jobType,
		status,
		config_snapshot: { seed: true },
		created_at: new Date(at.getTime() - minutesAgo * 60_000),
	});
}

/** How many DETECT_DRIFT jobs the environment has. */
async function driftJobs(envId: string): Promise<number> {
	const rows = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(and(eq(jobs.environment_id, envId), eq(jobs.job_type, "DETECT_DRIFT")));
	return rows.length;
}

describeIfDb("the drift sweep checks only environments whose infrastructure exists", () => {
	let projectId = "";
	const envs: Record<string, string> = {};

	beforeAll(async () => {
		const [p] = await db
			.insert(projects)
			.values({ user_id: USER, org_id: ORG, project_name: "drift-torn-down", region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const at = await dbNow(db);

		envs.live = await seedEnv(projectId, "live");
		await seedJob(projectId, envs.live, "DEPLOY", "SUCCESS", at, 120);

		envs.destroyed = await seedEnv(projectId, "destroyed", "DESTROYED");
		await seedJob(projectId, envs.destroyed, "DEPLOY", "SUCCESS", at, 120);
		await seedJob(projectId, envs.destroyed, "DESTROY", "SUCCESS", at, 60);

		// Torn down, then a plan moved it back to DRAFT: the status no longer says so, the jobs do.
		envs.replanned = await seedEnv(projectId, "destroyed-then-planned", "DRAFT");
		await seedJob(projectId, envs.replanned, "DEPLOY", "SUCCESS", at, 120);
		await seedJob(projectId, envs.replanned, "DESTROY", "SUCCESS", at, 60);

		envs.redeployed = await seedEnv(projectId, "destroyed-then-redeployed");
		await seedJob(projectId, envs.redeployed, "DEPLOY", "SUCCESS", at, 180);
		await seedJob(projectId, envs.redeployed, "DESTROY", "SUCCESS", at, 120);
		await seedJob(projectId, envs.redeployed, "DEPLOY", "SUCCESS", at, 60);

		envs.destroyFailed = await seedEnv(projectId, "destroy-failed", "FAILED");
		await seedJob(projectId, envs.destroyFailed, "DEPLOY", "SUCCESS", at, 120);
		await seedJob(projectId, envs.destroyFailed, "DESTROY", "FAILED", at, 60);

		envs.released = await seedEnv(projectId, "released", "RELEASED");
		await seedJob(projectId, envs.released, "DEPLOY", "SUCCESS", at, 120);

		await sweepDriftSchedule();
	});

	afterAll(async () => {
		await db.delete(jobs).where(eq(jobs.user_id, USER));
		await db.delete(projectEnvironments).where(eq(projectEnvironments.project_id, projectId));
		await db.delete(projects).where(eq(projects.id, projectId));
	});

	it("checks a deployed environment", async () => {
		expect(await driftJobs(envs.live)).toBe(1);
	});

	it("skips an environment torn down by a successful DESTROY", async () => {
		expect(await driftJobs(envs.destroyed)).toBe(0);
	});

	it("skips it after a later plan moved it back to DRAFT: the jobs decide, not the status", async () => {
		expect(await driftJobs(envs.replanned)).toBe(0);
	});

	it("checks it again once it was redeployed", async () => {
		expect(await driftJobs(envs.redeployed)).toBe(1);
	});

	it("checks one whose DESTROY failed: its resources may still exist", async () => {
		expect(await driftJobs(envs.destroyFailed)).toBe(1);
	});

	it("skips a released environment", async () => {
		expect(await driftJobs(envs.released)).toBe(0);
	});
});
