// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres, #9425): a successful DESTROY marks EVERY component row of the torn-down
// environment DESTROYED — the cluster, and its databases, caches and queues. Before the fix the
// finalizer marked only project_cluster, so a destroyed environment's database, cache and queue rows
// stayed ACTIVE, and the canvas (lib/canvas/node-status.ts resolveNodeStatus) drew them as live.
// The rows of another environment of the same project are not touched, and a straggler DESTROY
// success after a redeploy marks nothing.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import {
	jobs,
	projectCaches,
	projectCluster,
	projectDatabases,
	projectEnvironments,
	projectQueues,
	projects,
} from "@/lib/db/schema";
import type { ComponentStatus, ProjectStatus } from "@/lib/db/schema/enums";
import { finalizeDeployment } from "@/lib/jobs/finalize-deployment";
import { describeIfDb } from "./db";

const ORG = randomUUID();

describeIfDb("a DESTROY success marks the environment's databases, caches and queues DESTROYED (#9425)", () => {
	let projectId = "";

	/** One deployed environment in `status` with a live cluster, database, cache and queue. */
	async function deployedEnv(name: string, status: ProjectStatus): Promise<string> {
		const db = getServiceDb();
		const [env] = await db
			.insert(projectEnvironments)
			.values({
				project_id: projectId,
				user_id: ORG,
				name,
				status,
				is_default: name === "a",
				last_deployed_at: new Date(),
			})
			.returning({ id: projectEnvironments.id });
		const scope: { project_id: string; environment_id: string; status: ComponentStatus } = {
			project_id: projectId,
			environment_id: env.id,
			status: "ACTIVE",
		};
		await db.insert(projectCluster).values({ ...scope, cluster_name: `it-${name}` });
		await db.insert(projectDatabases).values({ ...scope, name: `db-${name}` });
		await db.insert(projectCaches).values({ ...scope, name: `cache-${name}` });
		await db.insert(projectQueues).values({ ...scope, name: `queue-${name}` });
		return env.id;
	}

	/** The status of every component row of `environmentId`, by table. */
	async function componentStatuses(environmentId: string): Promise<Record<string, ComponentStatus[]>> {
		const db = getServiceDb();
		const [cluster, databases, caches, queues] = await Promise.all([
			db.select({ s: projectCluster.status }).from(projectCluster).where(eq(projectCluster.environment_id, environmentId)),
			db.select({ s: projectDatabases.status }).from(projectDatabases).where(eq(projectDatabases.environment_id, environmentId)),
			db.select({ s: projectCaches.status }).from(projectCaches).where(eq(projectCaches.environment_id, environmentId)),
			db.select({ s: projectQueues.status }).from(projectQueues).where(eq(projectQueues.environment_id, environmentId)),
		]);
		return {
			cluster: cluster.map((r) => r.s),
			databases: databases.map((r) => r.s),
			caches: caches.map((r) => r.s),
			queues: queues.map((r) => r.s),
		};
	}

	/** A successful DESTROY job on `environmentId`, finalized as the status route finalizes it. */
	async function destroySucceeded(environmentId: string): Promise<void> {
		const [job] = await getServiceDb()
			.insert(jobs)
			.values({
				user_id: ORG,
				org_id: ORG,
				project_id: projectId,
				environment_id: environmentId,
				job_type: "DESTROY",
				status: "SUCCESS",
				config_snapshot: {},
			})
			.returning({ id: jobs.id });
		await finalizeDeployment(job.id);
	}

	beforeAll(async () => {
		const [p] = await getServiceDb()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: "destroy-components", region: "eu-west-1", iac_version: "1.0.0" })
			.returning({ id: projects.id });
		projectId = p.id;
	});

	afterAll(async () => {
		await getServiceDb().delete(jobs).where(eq(jobs.org_id, ORG));
		await getServiceDb().delete(projects).where(eq(projects.org_id, ORG));
	});

	it("marks every component of the torn-down environment DESTROYED, and leaves its sibling's alone", async () => {
		const torn = await deployedEnv("a", "DESTROYING");
		const sibling = await deployedEnv("b", "ACTIVE");

		await destroySucceeded(torn);

		expect(await componentStatuses(torn)).toEqual({
			cluster: ["DESTROYED"],
			databases: ["DESTROYED"],
			caches: ["DESTROYED"],
			queues: ["DESTROYED"],
		});
		expect(await componentStatuses(sibling)).toEqual({
			cluster: ["ACTIVE"],
			databases: ["ACTIVE"],
			caches: ["ACTIVE"],
			queues: ["ACTIVE"],
		});
	});

	it("a straggler DESTROY success after a redeploy marks nothing", async () => {
		const redeployed = await deployedEnv("c", "ACTIVE");

		await destroySucceeded(redeployed);

		expect(await componentStatuses(redeployed)).toEqual({
			cluster: ["ACTIVE"],
			databases: ["ACTIVE"],
			caches: ["ACTIVE"],
			queues: ["ACTIVE"],
		});
	});
});
