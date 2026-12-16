// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The DATABASE tier of the component machine (PX-L5b, #9388; spec §4.4 step 3, ruling D6): the real
// finalizer (lib/jobs/finalize-deployment.ts) against real Postgres, under seeded rounds of
// concurrent callbacks.
//
// The component column has no guard of its own (lib/state-machines/component.ts); what keeps it honest
// is the environment's CAS. So the thing pressed here is invariant I8 — no component ACTIVE under a
// DESTROYED environment — while a teardown finishes and stale DEPLOY successes race it:
//
//   [I8] a DESTROY success marks the cluster, databases, caches, queues, add-ons and the BYO module
//        DESTROYED (the add-ons since #9388);
//   [I8] 16 concurrent callbacks on a DESTROYING environment — DEPLOY successes that arrive late and
//        the DESTROY success — always
//        end with the environment DESTROYED and nothing ACTIVE behind it, whatever their order: a late
//        DEPLOY finds the environment outside deploySuccess's from-set and writes nothing, the BYO
//        module's pin included (before #9388 that one write ran ungated).

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { transitionEnv } from "@/lib/db/env-status";
import {
	jobs,
	projectAddons,
	projectCaches,
	projectCluster,
	projectDatabases,
	projectEnvironments,
	projectFabrics,
	projectIacSources,
	projectQueues,
	projects,
} from "@/lib/db/schema";
import type { ComponentStatus, ProjectStatus } from "@/lib/db/schema/enums";
import { finalizeDeployment } from "@/lib/jobs/finalize-deployment";
import { DB_ACTORS, race, rejected, runSettings, seededRandom } from "../exercise/state/invariants-db";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const PINNED_SHA = "2222222222222222222222222222222222222222";
const db = () => getServiceDb();

/** A BYO snapshot: what the finalizer reads to pin (DEPLOY) or clear (DESTROY) the module's commit. */
const BYO_SNAPSHOT = { iac_source: { commit_sha: PINNED_SHA } };

describeIfDb("exercise · the component machine under concurrent callbacks (I8)", () => {
	let projectId = "";
	let fabricId = "";
	let envId = "";

	beforeAll(async () => {
		const [p] = await db()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: `px-comp-${ORG.slice(0, 6)}`, region: "eu-central-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [f] = await db()
			.insert(projectFabrics)
			.values({ project_id: projectId, user_id: ORG, org_id: ORG, name: "px-comp" })
			.returning({ id: projectFabrics.id });
		fabricId = f.id;
		const [e] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, org_id: ORG, name: "prod", status: "ACTIVE", is_default: true, fabric_id: fabricId })
			.returning({ id: projectEnvironments.id });
		envId = e.id;
		const scope = { project_id: projectId, environment_id: envId };
		await db().insert(projectCluster).values({ ...scope, cluster_name: "px-comp" });
		await db().insert(projectDatabases).values({ ...scope, name: "orders" });
		await db().insert(projectCaches).values({ ...scope, name: "sessions" });
		await db().insert(projectQueues).values({ ...scope, name: "events" });
		await db().insert(projectAddons).values({ ...scope, addon_id: "kube-prometheus-stack" });
		await db()
			.insert(projectIacSources)
			.values({ ...scope, fabric_id: fabricId, repo_url: "https://github.com/acme/infra", commit_sha: PINNED_SHA });
	});

	afterAll(async () => {
		await db().delete(jobs).where(eq(jobs.project_id, projectId));
		for (const table of [projectAddons, projectQueues, projectCaches, projectDatabases, projectCluster, projectIacSources]) {
			await db().delete(table).where(eq(table.project_id, projectId));
		}
		await db().delete(projectEnvironments).where(eq(projectEnvironments.project_id, projectId));
		await db().delete(projectFabrics).where(eq(projectFabrics.project_id, projectId));
		await db().delete(projects).where(eq(projects.id, projectId));
	});

	/** Puts the environment in `env` and every component row ACTIVE, the BYO module pinned (test setup only). */
	async function deployedAndTearingDown(env: ProjectStatus): Promise<void> {
		await db().update(projectEnvironments).set({ status: env, last_deployed_at: new Date() }).where(eq(projectEnvironments.id, envId));
		const inEnv = (t: typeof projectCluster | typeof projectDatabases | typeof projectCaches | typeof projectQueues | typeof projectAddons) =>
			and(eq(t.project_id, projectId), eq(t.environment_id, envId));
		await db().update(projectCluster).set({ status: "ACTIVE" }).where(inEnv(projectCluster));
		await db().update(projectDatabases).set({ status: "ACTIVE" }).where(inEnv(projectDatabases));
		await db().update(projectCaches).set({ status: "ACTIVE" }).where(inEnv(projectCaches));
		await db().update(projectQueues).set({ status: "ACTIVE" }).where(inEnv(projectQueues));
		await db().update(projectAddons).set({ status: "ACTIVE" }).where(inEnv(projectAddons));
		await db().update(projectIacSources).set({ status: "ACTIVE", deployed_commit_sha: PINNED_SHA }).where(eq(projectIacSources.project_id, projectId));
	}

	/** A finished job of `type` on the environment; a DEPLOY carries the metadata that reaches its CAS. */
	async function succeededJob(type: "DEPLOY" | "DESTROY"): Promise<string> {
		const [j] = await db()
			.insert(jobs)
			.values({
				user_id: ORG,
				org_id: ORG,
				project_id: projectId,
				environment_id: envId,
				job_type: type,
				status: "SUCCESS",
				config_snapshot: BYO_SNAPSHOT,
				execution_metadata: type === "DEPLOY" ? { cluster_name: "px-comp", cluster_endpoint: "https://late.example" } : null,
				requires_self_runner: false,
			})
			.returning({ id: jobs.id });
		return j.id;
	}

	/** Every component row's status, keyed `table:name`, and the BYO module's pin. */
	async function components(): Promise<{ statuses: Record<string, ComponentStatus>; pin: string | null }> {
		const statuses: Record<string, ComponentStatus> = {};
		const [cluster] = await db().select({ s: projectCluster.status }).from(projectCluster).where(eq(projectCluster.environment_id, envId));
		statuses.cluster = cluster.s;
		for (const r of await db().select({ n: projectDatabases.name, s: projectDatabases.status }).from(projectDatabases).where(eq(projectDatabases.environment_id, envId))) statuses[`database:${r.n}`] = r.s;
		for (const r of await db().select({ n: projectCaches.name, s: projectCaches.status }).from(projectCaches).where(eq(projectCaches.environment_id, envId))) statuses[`cache:${r.n}`] = r.s;
		for (const r of await db().select({ n: projectQueues.name, s: projectQueues.status }).from(projectQueues).where(eq(projectQueues.environment_id, envId))) statuses[`queue:${r.n}`] = r.s;
		for (const r of await db().select({ n: projectAddons.addon_id, s: projectAddons.status }).from(projectAddons).where(eq(projectAddons.environment_id, envId))) statuses[`addon:${r.n}`] = r.s;
		const [iac] = await db()
			.select({ s: projectIacSources.status, pin: projectIacSources.deployed_commit_sha })
			.from(projectIacSources)
			.where(eq(projectIacSources.project_id, projectId));
		statuses.iac = iac.s;
		return { statuses, pin: iac.pin };
	}

	/** The environment's status now. */
	async function envStatus(): Promise<ProjectStatus> {
		const [row] = await db().select({ s: projectEnvironments.status }).from(projectEnvironments).where(eq(projectEnvironments.id, envId));
		return row.s;
	}

	it("[I8] a DESTROY success marks every component row DESTROYED, the add-ons and the BYO module included", async () => {
		await deployedAndTearingDown("DESTROYING");
		const destroy = await succeededJob("DESTROY");
		// As the status route drives it: finalize first, then the environment's destroySuccess.
		await finalizeDeployment(destroy);
		expect(await transitionEnv(db(), envId, "destroySuccess", destroy)).toBe(true);
		expect(await envStatus()).toBe("DESTROYED");
		const { statuses, pin } = await components();
		expect(Object.entries(statuses).filter(([, s]) => s !== "DESTROYED")).toEqual([]);
		expect(pin).toBeNull();
	});

	it("[I8] a late DEPLOY success after the teardown writes nothing: the BYO module stays DESTROYED and unpinned", async () => {
		// Continues from the DESTROYED environment the previous case left.
		expect(await envStatus()).toBe("DESTROYED");
		const late = await succeededJob("DEPLOY");
		await finalizeDeployment(late);
		expect(await envStatus()).toBe("DESTROYED");
		const { statuses, pin } = await components();
		expect(Object.entries(statuses).filter(([, s]) => s === "ACTIVE")).toEqual([]);
		expect(pin).toBeNull();
	});

	it(`[I8] ${DB_ACTORS} concurrent callbacks — late DEPLOY successes racing the DESTROY success — never leave a component ACTIVE under DESTROYED`, async () => {
		const { seed, sequences } = runSettings(10);
		const problems: string[] = [];
		for (let round = 0; round < sequences; round++) {
			const rng = seededRandom(seed + 900 + round);
			// The teardown is running (destroyStart moved the environment to DESTROYING); the late DEPLOY
			// successes are of deploys it superseded.
			await deployedAndTearingDown("DESTROYING");
			// One DESTROY success and the rest late DEPLOY successes, in a seeded order.
			const destroyAt = Math.floor(rng() * DB_ACTORS);
			const ids = await Promise.all(Array.from({ length: DB_ACTORS }, (_, i) => succeededJob(i === destroyAt ? "DESTROY" : "DEPLOY")));
			const results = await race(DB_ACTORS, async (i) => {
				await finalizeDeployment(ids[i]);
				if (i === destroyAt) await transitionEnv(db(), envId, "destroySuccess", ids[i]);
			});
			for (const r of rejected(results)) problems.push(`seed ${seed + 900 + round}: a callback threw: ${r}`);
			const env = await envStatus();
			const { statuses, pin } = await components();
			const active = Object.entries(statuses).filter(([, s]) => s === "ACTIVE").map(([k]) => k);
			if (env !== "DESTROYED") problems.push(`seed ${seed + 900 + round}: environment ended ${env}, not DESTROYED`);
			if (env === "DESTROYED" && active.length > 0) problems.push(`seed ${seed + 900 + round}: I8 ${active.join(", ")} ACTIVE under DESTROYED`);
			if (env === "DESTROYED" && pin !== null) problems.push(`seed ${seed + 900 + round}: the BYO module is still pinned under DESTROYED`);
		}
		expect(problems).toEqual([]);
	});
});
