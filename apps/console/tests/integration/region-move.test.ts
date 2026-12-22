// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: moving an environment to another region (lib/projects/region-move-write.ts) against
// real Postgres. `applyRegionMove` is what `updateProjectDesign` runs for every design write — the
// board, the CLI's design route and MCP's apply_design_patch — and `readPendingRegionMove` is what
// the review's warning reads. The rules themselves are tests/lib/projects/region-move.test.ts's
// subject; here: what lands in which row, what a refusal leaves untouched, and that the job history
// (a failed deploy that began applying) is what makes an environment hold resources.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities, jobs, projectEnvironments, projectFabrics, projects, resourceHierarchy } from "@/lib/db/schema";
import { RegionMoveRefusedError } from "@/lib/projects/region-move";
import { applyRegionMove, readPendingRegionMove } from "@/lib/projects/region-move-write";
import { insertProjectWithDefaultFabric } from "@/lib/queries/projects";
import { describeIfDb } from "./db";

const USER = randomUUID();
const ORG = randomUUID();
const projectIds: string[] = [];
const identityIds: string[] = [];

/** One identity of `provider` in ORG. */
async function seedIdentity(provider: "aws" | "azure"): Promise<string> {
	const [row] = await getServiceDb()
		.insert(cloudIdentities)
		.values({ user_id: USER, org_id: ORG, provider, name: `it-rm-${provider}-${randomUUID().slice(0, 8)}` })
		.returning({ id: cloudIdentities.id });
	identityIds.push(row.id);
	return row.id;
}

/** A project in `region` with the default shape: production (dedicated) + preview (namespace guest). */
async function seedProject(identityId: string, region: string) {
	const { project } = await getServiceDb().transaction((tx) =>
		insertProjectWithDefaultFabric(tx, {
			project_name: `it-rm-${randomUUID().slice(0, 8)}`,
			region,
			cloud_identity_id: identityId,
			iac_version: "1.9.5",
			environment_stage: "production",
			owner: USER,
			orgId: ORG,
		}),
	);
	projectIds.push(project.id);
	const envs = await getServiceDb()
		.select({ id: projectEnvironments.id, isDefault: projectEnvironments.is_default, fabricId: projectEnvironments.fabric_id })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, project.id));
	const production = envs.find((e) => e.isDefault);
	const preview = envs.find((e) => !e.isDefault);
	if (!production || !preview) throw new Error("expected the production + preview shape");
	return { projectId: project.id, production, preview };
}

/** A DEPLOY of `envId` frozen in `region`. */
async function seedDeploy(projectId: string, envId: string, region: string, how: "success" | "failed-applying") {
	await getServiceDb()
		.insert(jobs)
		.values({
			user_id: USER,
			org_id: ORG,
			project_id: projectId,
			environment_id: envId,
			job_type: "DEPLOY",
			status: how === "success" ? "SUCCESS" : "FAILED",
			config_snapshot: { region },
			execution_metadata: how === "success" ? {} : { apply_started_at: "2026-12-22T08:00:00.000Z" },
		});
	if (how === "success") {
		await getServiceDb()
			.update(projectEnvironments)
			.set({ last_deployed_at: new Date() })
			.where(eq(projectEnvironments.id, envId));
	}
}

/** The regions as stored: the project's, each environment's and the Fabric's. */
async function stored(projectId: string) {
	const db = getServiceDb();
	const [project] = await db.select({ region: projects.region }).from(projects).where(eq(projects.id, projectId));
	const envs = await db
		.select({ id: projectEnvironments.id, region: projectEnvironments.region })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, projectId));
	const fabrics = await db
		.select({ region: projectFabrics.region })
		.from(projectFabrics)
		.where(eq(projectFabrics.project_id, projectId));
	return { project: project?.region, envs: new Map(envs.map((e) => [e.id, e.region])), fabrics: fabrics.map((f) => f.region) };
}

/** Runs `applyRegionMove` in its own transaction, as the design write does. */
function move(projectId: string, environmentId: string, next: string, identityId: string) {
	return getServiceDb().transaction((tx) => applyRegionMove(tx, { projectId, environmentId, next, identityId }));
}

describeIfDb("region move (integration)", () => {
	let aws: string;
	let azure: string;

	beforeAll(async () => {
		aws = await seedIdentity("aws");
		azure = await seedIdentity("azure");
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(jobs).where(eq(jobs.org_id, ORG));
		if (projectIds.length > 0) {
			await db.delete(projectEnvironments).where(inArray(projectEnvironments.project_id, projectIds));
			await db.delete(projectFabrics).where(inArray(projectFabrics.project_id, projectIds));
			await db
				.delete(resourceHierarchy)
				.where(and(eq(resourceHierarchy.child_type, "project"), inArray(resourceHierarchy.child_id, projectIds)));
			await db.delete(projects).where(inArray(projects.id, projectIds));
		}
		if (identityIds.length > 0) await db.delete(cloudIdentities).where(inArray(cloudIdentities.id, identityIds));
	});

	it("moves a never-deployed default environment with its guest, its Fabric and the project's region", async () => {
		const p = await seedProject(aws, "us-east-1");
		await expect(move(p.projectId, p.production.id, "eu-west-1", aws)).resolves.toEqual({
			from: "us-east-1",
			to: "eu-west-1",
		});
		const after = await stored(p.projectId);
		expect(after.project).toBe("eu-west-1");
		expect(after.envs.get(p.production.id)).toBe("eu-west-1");
		// The preview environment runs on production's cluster, so it is where that cluster is.
		expect(after.envs.get(p.preview.id)).toBe("eu-west-1");
		expect(after.fabrics).toEqual(["eu-west-1"]);
		// Nothing applied, so there is nothing for the review to warn about.
		await expect(readPendingRegionMove(getServiceDb(), p.production.id)).resolves.toBeNull();
	});

	it("is a no-op when the region does not change", async () => {
		const p = await seedProject(aws, "us-east-1");
		await expect(move(p.projectId, p.production.id, "us-east-1", aws)).resolves.toBeNull();
	});

	it("refuses to move a guest environment on its own", async () => {
		const p = await seedProject(azure, "swedencentral");
		await expect(move(p.projectId, p.preview.id, "northeurope", azure)).rejects.toBeInstanceOf(RegionMoveRefusedError);
		expect((await stored(p.projectId)).envs.get(p.preview.id)).toBe("swedencentral");
	});

	it("refuses an AWS move while the environment holds resources, and writes nothing", async () => {
		const p = await seedProject(aws, "eu-north-1");
		await seedDeploy(p.projectId, p.production.id, "eu-north-1", "success");
		await expect(move(p.projectId, p.production.id, "eu-west-1", aws)).rejects.toThrow(/Destroy the environment first/);
		const after = await stored(p.projectId);
		expect(after.project).toBe("eu-north-1");
		expect(after.envs.get(p.production.id)).toBe("eu-north-1");
		expect(after.fabrics).toEqual(["eu-north-1"]);
	});

	it("moves an Azure environment a capacity failure left part-built, and the review then warns", async () => {
		const p = await seedProject(azure, "swedencentral");
		await seedDeploy(p.projectId, p.production.id, "swedencentral", "failed-applying");
		await expect(move(p.projectId, p.production.id, "northeurope", azure)).resolves.toEqual({
			from: "swedencentral",
			to: "northeurope",
		});
		expect((await stored(p.projectId)).envs.get(p.production.id)).toBe("northeurope");
		await expect(readPendingRegionMove(getServiceDb(), p.production.id)).resolves.toEqual({
			from: "swedencentral",
			to: "northeurope",
		});
		// Moving back to where the resources are clears the warning.
		await move(p.projectId, p.production.id, "swedencentral", azure);
		await expect(readPendingRegionMove(getServiceDb(), p.production.id)).resolves.toBeNull();
	});

	it("the same AWS environment may move once it was torn down", async () => {
		const p = await seedProject(aws, "eu-north-1");
		await seedDeploy(p.projectId, p.production.id, "eu-north-1", "failed-applying");
		await expect(move(p.projectId, p.production.id, "eu-west-1", aws)).rejects.toBeInstanceOf(RegionMoveRefusedError);
		await getServiceDb().insert(jobs).values({
			user_id: USER,
			org_id: ORG,
			project_id: p.projectId,
			environment_id: p.production.id,
			job_type: "DESTROY",
			status: "SUCCESS",
			config_snapshot: { region: "eu-north-1" },
		});
		await expect(move(p.projectId, p.production.id, "eu-west-1", aws)).resolves.toEqual({
			from: "eu-north-1",
			to: "eu-west-1",
		});
	});
});
