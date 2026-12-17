// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#9519): a cancelled PLAN, DEPLOY or DESTROY moves its environment out of the in-flight
// status its enqueue set, at once, through the environment machine — against real Postgres, where the
// move is the `set_env_status` compare-and-set and a new enqueue is refused while the environment is
// in flight.
//
// Before the fix the cancel moved only the job; the environment stayed QUEUED and every new plan,
// deploy or destroy was refused until the convergence backstop settled it, 5 to 6 minutes later
// (API-tier finding px-l5e-cancel-strands-env). A promotion's DEPLOY withdrawn before any runner
// claimed it left the same QUEUED behind (#9507).

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

// The cancel asks the PDP for the project's operation; the decision is not under test here.
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ enforce: async () => undefined }) }));

import { getServiceDb } from "@/lib/db";
import { transitionEnv } from "@/lib/db/env-status";
import { jobs, projectEnvironments, projects } from "@/lib/db/schema";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { cancelJobAs, type RunInScope } from "@/lib/jobs/cancel";
import { settleEnvForCancelledJob } from "@/lib/jobs/settle-env";
import { withdrawQueuedJob } from "@/lib/jobs/withdraw";
import { prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const db = () => getServiceDb();
let projectId: string;
const seededJobs: string[] = [];

/** An environment in flight (`status`), deployed or not; returns its id. */
async function seedEnv(status: ProjectStatus, deployed: boolean): Promise<string> {
	const [e] = await db()
		.insert(projectEnvironments)
		.values({
			project_id: projectId,
			user_id: ORG,
			name: `e-${randomUUID().slice(0, 8)}`,
			status,
			is_default: false,
			last_deployed_at: deployed ? new Date() : null,
		})
		.returning({ id: projectEnvironments.id });
	return e.id;
}

/** A lifecycle job on `environmentId`; returns its id. */
async function seedJob(
	environmentId: string,
	jobType: "PLAN" | "DEPLOY" | "DESTROY",
	status: "QUEUED" | "PROCESSING" | "CANCELLED",
	idempotencyKey: string | null = null,
): Promise<string> {
	const [j] = await db()
		.insert(jobs)
		.values({
			user_id: ORG,
			org_id: ORG,
			project_id: projectId,
			environment_id: environmentId,
			job_type: jobType,
			status,
			config_snapshot: {},
			idempotency_key: idempotencyKey,
		})
		.returning({ id: jobs.id });
	seededJobs.push(j.id);
	return j.id;
}

/** An environment's status, freshly read. */
async function envStatus(envId: string): Promise<ProjectStatus | undefined> {
	const [row] = await db()
		.select({ status: projectEnvironments.status })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, envId));
	return row?.status;
}

/** A person's cancel of `jobId`, through the console's own cancel. */
function cancelJob(jobId: string) {
	const run: RunInScope = (work) => db().transaction((tx) => work(tx));
	return cancelJobAs({ userId: ORG, orgId: ORG }, jobId, sql`true`, run);
}

describeIfDb("a cancelled lifecycle job settles its environment at once (#9519)", () => {
	beforeAll(async () => {
		const [p] = await db()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: `cancel-env-${ORG.slice(0, 6)}`, region: "eu-central-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		// A project holds exactly one default environment (a deferred constraint); the ones under test are not it.
		await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, name: "dev", status: "ACTIVE", is_default: true });
	});

	afterEach(async () => {
		// jobs.project_id is ON DELETE SET NULL, so the jobs go explicitly.
		if (seededJobs.length) await db().delete(jobs).where(inArray(jobs.id, seededJobs));
		seededJobs.length = 0;
	});

	afterAll(async () => {
		await db().delete(projects).where(eq(projects.id, projectId));
	});

	it("a queued PLAN cancelled on a deployed environment returns it to ACTIVE, and a new deploy is accepted", async () => {
		const env = await seedEnv("QUEUED", true);
		const plan = await seedJob(env, "PLAN", "QUEUED");
		// Control: while it is in flight, a new enqueue is refused.
		expect(await transitionEnv(db(), env, "enqueueDeploy", null, { silent: true })).toBe(false);

		expect(await cancelJob(plan)).toEqual({ kind: "cancelled", signalled: false });

		expect(await envStatus(env)).toBe("ACTIVE");
		expect(await transitionEnv(db(), env, "enqueueDeploy", null)).toBe(true);
	});

	it("a queued DEPLOY or DESTROY cancelled before any runner held it changed nothing: the environment rests where it was", async () => {
		const fresh = await seedEnv("QUEUED", false);
		const deploy = await seedJob(fresh, "DEPLOY", "QUEUED");
		await cancelJob(deploy);
		expect(await envStatus(fresh)).toBe("DRAFT");

		const live = await seedEnv("QUEUED", true);
		const destroy = await seedJob(live, "DESTROY", "QUEUED");
		await cancelJob(destroy);
		expect(await envStatus(live)).toBe("ACTIVE");
	});

	it("a runner's CANCELLED report settles a DEPLOY's environment FAILED and a PLAN's by its footprint", async () => {
		const deploying = await seedEnv("PROVISIONING", false);
		const deploy = await seedJob(deploying, "DEPLOY", "CANCELLED");
		expect(await settleEnvForCancelledJob(db(), deploy, "runnerCancelled")).toBe(true);
		expect(await envStatus(deploying)).toBe("FAILED");

		const planning = await seedEnv("QUEUED", true);
		const plan = await seedJob(planning, "PLAN", "CANCELLED");
		expect(await settleEnvForCancelledJob(db(), plan, "runnerCancelled")).toBe(true);
		expect(await envStatus(planning)).toBe("ACTIVE");
	});

	it("a promotion's DEPLOY withdrawn before any runner claimed it returns the environment to where it was (#9507)", async () => {
		const env = await seedEnv("QUEUED", true);
		const deploy = await seedJob(env, "DEPLOY", "QUEUED");

		expect(await withdrawQueuedJob(db(), deploy, "The promotion was cancelled before its deploy started")).toBe(true);

		expect(await envStatus(env)).toBe("ACTIVE");
	});

	it("leaves the environment to another lifecycle job still in flight on it", async () => {
		const env = await seedEnv("QUEUED", true);
		const cancelled = await seedJob(env, "PLAN", "QUEUED");
		await seedJob(env, "DEPLOY", "PROCESSING");

		await cancelJob(cancelled);

		expect(await envStatus(env)).toBe("QUEUED");
	});

	it("never moves an environment that already left the in-flight states, nor one for a pull request's candidate PLAN", async () => {
		const settled = await seedEnv("FAILED", false);
		const late = await seedJob(settled, "DEPLOY", "CANCELLED");
		expect(await settleEnvForCancelledJob(db(), late, "unclaimed")).toBe(false);
		expect(await envStatus(settled)).toBe("FAILED");

		const queued = await seedEnv("QUEUED", true);
		const candidate = await seedJob(queued, "PLAN", "CANCELLED", prPlanJobKey(randomUUID()));
		expect(await settleEnvForCancelledJob(db(), candidate, "unclaimed")).toBe(false);
		expect(await envStatus(queued)).toBe("QUEUED");
	});
});
