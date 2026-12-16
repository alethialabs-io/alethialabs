// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres, #9466): "Mark as destroyed" (app/server/actions/missing-cluster.ts)
// records an environment's components in the SAME transaction as its markDestroyed CAS.
//
// Before the fix it marked only the cluster row, so the environment's databases, caches, queues,
// add-ons and BYO module stayed ACTIVE under a DESTROYED environment (invariant I8), and the canvas
// drew them live. The evidence behind the action is about the CLUSTER, so what it may say depends on
// where each component ran (lib/clusters/mark-destroyed-components.ts):
//
//   · in the cluster — add-ons, and a compute-only cloud's databases, caches and queues → DESTROYED;
//   · outside it — a managed database, cache or queue, a row on another cloud account, a BYO module →
//     FAILED with a "may still exist" message: never recorded gone, never left looking live.
//
// The action runs for real — the observation read, PDP and the activity log are stubbed (proven in
// tests/actions/missing-cluster.test.ts); the CAS, RLS and every write are Postgres's.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { describeIfDb } from "./db";

const m = vi.hoisted(() => ({ authorizeDeferred: vi.fn(), readEnvironmentObservation: vi.fn() }));

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeDeferred: m.authorizeDeferred,
}));
vi.mock("@/lib/clusters/missing", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/clusters/missing")>()),
	readEnvironmentObservation: m.readEnvironmentObservation,
}));
vi.mock("@/lib/authz/activity", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/activity")>()),
	recordActivity: vi.fn(),
}));
vi.mock("@/lib/alerts/emit", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/alerts/emit")>()),
	emitActionEvent: vi.fn(),
}));

import { markEnvironmentDestroyedAction } from "@/app/server/actions/missing-cluster";
import { BYO_MODULE_MAY_STILL_EXIST, MANAGED_MAY_STILL_EXIST } from "@/lib/clusters/mark-destroyed-components";
import { getServiceDb } from "@/lib/db";
import {
	cloudIdentities,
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
import type { CloudProvider, ComponentStatus, ProjectStatus } from "@/lib/db/schema/enums";

const ORG = randomUUID();
const PINNED_SHA = "a".repeat(40);
const db = () => getServiceDb();

/** A component row's status and message, as a reader sees it. */
interface Row {
	name: string;
	status: ComponentStatus;
	message: string | null;
}

/** Every component row of `environmentId`, by table, sorted by name. */
async function componentsOf(environmentId: string): Promise<Record<string, Row[]>> {
	const sortRows = (rows: Row[]) => [...rows].sort((a, b) => a.name.localeCompare(b.name));
	const [cluster, addons, databases, caches, queues] = await Promise.all([
		db()
			.select({ name: projectCluster.cluster_name, status: projectCluster.status, message: projectCluster.status_message })
			.from(projectCluster)
			.where(eq(projectCluster.environment_id, environmentId)),
		db()
			.select({ name: projectAddons.addon_id, status: projectAddons.status, message: projectAddons.status_message })
			.from(projectAddons)
			.where(eq(projectAddons.environment_id, environmentId)),
		db()
			.select({ name: projectDatabases.name, status: projectDatabases.status, message: projectDatabases.status_message })
			.from(projectDatabases)
			.where(eq(projectDatabases.environment_id, environmentId)),
		db()
			.select({ name: projectCaches.name, status: projectCaches.status, message: projectCaches.status_message })
			.from(projectCaches)
			.where(eq(projectCaches.environment_id, environmentId)),
		db()
			.select({ name: projectQueues.name, status: projectQueues.status, message: projectQueues.status_message })
			.from(projectQueues)
			.where(eq(projectQueues.environment_id, environmentId)),
	]);
	return {
		cluster: sortRows(cluster.map((r) => ({ ...r, name: r.name ?? "" }))),
		addons: sortRows(addons),
		databases: sortRows(databases),
		caches: sortRows(caches),
		queues: sortRows(queues),
	};
}

/** The environment's status now. */
async function envStatus(environmentId: string): Promise<ProjectStatus> {
	const [row] = await db()
		.select({ status: projectEnvironments.status })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, environmentId));
	return row.status;
}

/** I8: the component rows of a DESTROYED environment that still read ACTIVE. */
async function activeUnderDestroyed(environmentId: string): Promise<string[]> {
	if ((await envStatus(environmentId)) !== "DESTROYED") return [];
	const tables = await componentsOf(environmentId);
	return Object.entries(tables).flatMap(([table, rows]) =>
		rows.filter((r) => r.status === "ACTIVE").map((r) => `${table}:${r.name}`),
	);
}

describeIfDb("Mark as destroyed records the environment's components by where they ran (#9466)", () => {
	const identities: Partial<Record<CloudProvider, string>> = {};
	const projectIds: string[] = [];

	/** An org-scoped cloud account on `provider`. */
	async function identity(provider: CloudProvider): Promise<string> {
		const [row] = await db()
			.insert(cloudIdentities)
			.values({ user_id: ORG, org_id: ORG, scope: "org", provider, name: `it-9466-${provider}-${ORG.slice(0, 8)}` })
			.returning({ id: cloudIdentities.id });
		return row.id;
	}

	/** A project on the `provider` account. */
	async function project(name: string, provider: CloudProvider): Promise<string> {
		const [p] = await db()
			.insert(projects)
			.values({
				user_id: ORG,
				org_id: ORG,
				project_name: `${name}-${ORG.slice(0, 6)}`,
				region: "eu-central-1",
				iac_version: "1.9.5",
				cloud_identity_id: identities[provider],
			})
			.returning({ id: projects.id });
		projectIds.push(p.id);
		return p.id;
	}

	/**
	 * A deployed environment in `status` on its own Fabric: a live cluster, one add-on, a database, a
	 * cache and a queue. Returns the environment's and the Fabric's ids.
	 */
	async function deployedEnv(
		projectId: string,
		name: string,
		status: ProjectStatus,
	): Promise<{ environmentId: string; fabricId: string }> {
		const [f] = await db()
			.insert(projectFabrics)
			.values({ project_id: projectId, user_id: ORG, org_id: ORG, name: `fabric-${name}` })
			.returning({ id: projectFabrics.id });
		const [env] = await db()
			.insert(projectEnvironments)
			.values({
				project_id: projectId,
				user_id: ORG,
				org_id: ORG,
				name,
				status,
				fabric_id: f.id,
				is_default: name === "a",
				last_deployed_at: new Date(),
			})
			.returning({ id: projectEnvironments.id });
		const scope: { project_id: string; environment_id: string; status: ComponentStatus } = {
			project_id: projectId,
			environment_id: env.id,
			status: "ACTIVE",
		};
		await db().insert(projectCluster).values({ ...scope, cluster_name: `it-${name}` });
		await db().insert(projectAddons).values({ ...scope, addon_id: "kube-prometheus-stack" });
		await db().insert(projectDatabases).values({ ...scope, name: "db" });
		await db().insert(projectCaches).values({ ...scope, name: "cache" });
		await db().insert(projectQueues).values({ ...scope, name: "queue" });
		return { environmentId: env.id, fabricId: f.id };
	}

	/** Runs the action for `environmentId`, as a member of ORG with the cluster observed missing. */
	async function mark(projectId: string, environmentId: string) {
		m.readEnvironmentObservation.mockResolvedValue({
			environmentId,
			environmentName: "prod",
			projectId,
			projectName: "shop",
			status: "ACTIVE",
			observation: { kind: "missing", source: "drift", observedAt: "2026-12-16T00:00:00.000Z", deleted: ["aws_eks_cluster.main"] },
		});
		return markEnvironmentDestroyedAction({ projectId, environmentId });
	}

	beforeAll(async () => {
		identities.aws = await identity("aws");
		identities.hetzner = await identity("hetzner");
	});

	beforeEach(() => {
		m.authorizeDeferred.mockResolvedValue({ credential: "session", userId: ORG, orgId: ORG });
	});

	afterAll(async () => {
		// Every component, environment, Fabric and BYO source row cascades from its project.
		if (projectIds.length > 0) await db().delete(projects).where(inArray(projects.id, projectIds));
		await db().delete(cloudIdentities).where(eq(cloudIdentities.org_id, ORG));
	});

	it("[I8] on a cloud with managed services: in-cluster rows DESTROYED, managed ones FAILED with why, none ACTIVE", async () => {
		const projectId = await project("mark-aws", "aws");
		const { environmentId, fabricId } = await deployedEnv(projectId, "a", "ACTIVE");
		const sibling = await deployedEnv(projectId, "b", "ACTIVE");
		// A never-deployed queue stays PENDING: it claims nothing exists.
		await db().insert(projectQueues).values({ project_id: projectId, environment_id: environmentId, name: "queue-new" });
		await db().insert(projectIacSources).values({
			project_id: projectId,
			environment_id: environmentId,
			fabric_id: fabricId,
			repo_url: "https://github.com/acme/infra",
			deployed_commit_sha: PINNED_SHA,
			status: "ACTIVE",
		});

		const result = await mark(projectId, environmentId);

		expect(result.ok).toBe(true);
		expect(await envStatus(environmentId)).toBe("DESTROYED");
		const managed = { status: "FAILED", message: MANAGED_MAY_STILL_EXIST };
		expect(await componentsOf(environmentId)).toEqual({
			cluster: [{ name: "it-a", status: "DESTROYED", message: null }],
			addons: [{ name: "kube-prometheus-stack", status: "DESTROYED", message: null }],
			databases: [{ name: "db", ...managed }],
			caches: [{ name: "cache", ...managed }],
			queues: [
				{ name: "queue", ...managed },
				{ name: "queue-new", status: "PENDING", message: null },
			],
		});
		// The BYO module is flagged, and keeps the commit it applied: detaching it stays blocked while
		// what it created may still exist.
		const [byo] = await db()
			.select({ status: projectIacSources.status, message: projectIacSources.status_message, sha: projectIacSources.deployed_commit_sha })
			.from(projectIacSources)
			.where(eq(projectIacSources.fabric_id, fabricId));
		expect(byo).toEqual({ status: "FAILED", message: BYO_MODULE_MAY_STILL_EXIST, sha: PINNED_SHA });
		expect(await activeUnderDestroyed(environmentId)).toEqual([]);

		// The sibling environment is not touched.
		expect(await envStatus(sibling.environmentId)).toBe("ACTIVE");
		const untouched = await componentsOf(sibling.environmentId);
		expect(Object.values(untouched).flat().map((r) => r.status)).toEqual(Array(5).fill("ACTIVE"));
	});

	it("[I8] on a compute-only cloud: data services on the project's account ran in the cluster and are DESTROYED", async () => {
		const projectId = await project("mark-hetzner", "hetzner");
		const { environmentId } = await deployedEnv(projectId, "a", "ACTIVE");
		// A database placed on another cloud account is a managed service there, whatever the project's cloud.
		await db().insert(projectDatabases).values({
			project_id: projectId,
			environment_id: environmentId,
			name: "db-elsewhere",
			cloud_identity_id: identities.aws,
			status: "ACTIVE",
		});
		// One placed explicitly on the project's own account ran in the cluster like the inheriting ones.
		await db().insert(projectDatabases).values({
			project_id: projectId,
			environment_id: environmentId,
			name: "db-own",
			cloud_identity_id: identities.hetzner,
			status: "ACTIVE",
		});

		const result = await mark(projectId, environmentId);

		expect(result.ok).toBe(true);
		const gone = { status: "DESTROYED", message: null };
		expect(await componentsOf(environmentId)).toEqual({
			cluster: [{ name: "it-a", ...gone }],
			addons: [{ name: "kube-prometheus-stack", ...gone }],
			databases: [
				{ name: "db", ...gone },
				{ name: "db-elsewhere", status: "FAILED", message: MANAGED_MAY_STILL_EXIST },
				{ name: "db-own", ...gone },
			],
			caches: [{ name: "cache", ...gone }],
			queues: [{ name: "queue", ...gone }],
		});
		expect(await activeUnderDestroyed(environmentId)).toEqual([]);
	});

	it("refused while a job is in flight: the CAS does not move, and no component is written", async () => {
		const projectId = await project("mark-inflight", "aws");
		const { environmentId } = await deployedEnv(projectId, "a", "QUEUED");

		const result = await mark(projectId, environmentId);

		expect(result.ok ? null : result.error.kind).toBe("conflict");
		expect(await envStatus(environmentId)).toBe("QUEUED");
		const rows = await componentsOf(environmentId);
		expect(Object.values(rows).flat().map((r) => r.status)).toEqual(Array(5).fill("ACTIVE"));
	});
});
