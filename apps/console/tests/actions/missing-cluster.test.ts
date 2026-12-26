// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #6736: "Mark as destroyed" (app/server/actions/missing-cluster.ts) is a person's ruling on a cluster
// found deleted outside Alethia. It takes the environment destroy's permission, RE-DERIVES the
// observation and refuses unless it is still `missing`, refuses while a job is in flight, and on
// success writes the environment and its cluster rows DESTROYED — no job, no cloud call — then
// records who decided it and on what evidence. Since #9466 the same transaction records what ran in the
// cluster (add-ons; a compute-only cloud's data services) DESTROYED and flags a managed database, cache
// or queue, and a BYO module, FAILED with a "may still exist" message. The real-Postgres half is
// tests/integration/mark-destroyed-components.test.ts.

import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/lib/authz/types";
import { BYO_MODULE_MAY_STILL_EXIST, MANAGED_MAY_STILL_EXIST } from "@/lib/clusters/mark-destroyed-components";
import {
	projectAddons,
	projectCaches,
	projectCluster,
	projectDatabases,
	projectEnvironments,
	projectIacSources,
	projectQueues,
} from "@/lib/db/schema";

const m = vi.hoisted(() => ({
	authorizeDeferred: vi.fn(),
	readEnvironmentObservation: vi.fn(),
	transitionEnv: vi.fn(),
	recordActivity: vi.fn(),
	emitActionEvent: vi.fn(),
	updates: [] as { table: unknown; set: Record<string, unknown>; where: unknown }[],
	/** What the service read of the project's cloud account returns. */
	cloud: [] as { identityId: string | null; provider: string | null }[],
	/** What the transaction's read of the environment's Fabric returns. */
	placed: [] as { fabricId: string | null }[],
}));

vi.mock("@/lib/authz/guard", () => ({ authorizeDeferred: m.authorizeDeferred }));
vi.mock("@/lib/clusters/missing", () => ({
	readEnvironmentObservation: m.readEnvironmentObservation,
	environmentLabel: (e: { projectName: string; environmentName: string }) => `${e.projectName} / ${e.environmentName}`,
}));
vi.mock("@/lib/db/env-status", () => ({ transitionEnv: m.transitionEnv }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: m.recordActivity }));
vi.mock("@/lib/alerts/emit", () => ({ emitActionEvent: m.emitActionEvent }));
vi.mock("@/lib/alerts/job-failure", () => ({ resolveEnvironmentDestroyed: vi.fn() }));
vi.mock("@/lib/db", () => {
	/** A read chain that resolves to `rows` whichever builder methods it is called through. */
	const chain = (rows: () => unknown[]) => {
		const link: Record<string, unknown> = {};
		for (const k of ["from", "leftJoin", "innerJoin", "where"]) link[k] = () => link;
		link.limit = () => Promise.resolve(rows());
		return link;
	};
	return {
		getServiceDb: () => ({ select: () => chain(() => m.cloud) }),
		withActorScope: async (_actor: unknown, fn: (tx: unknown) => Promise<unknown>) => {
			const tx = {
				select: () => chain(() => m.placed),
				update: (table: unknown) => ({
					set: (set: Record<string, unknown>) => ({
						where: (where: unknown) => {
							m.updates.push({ table, set, where });
							return Promise.resolve();
						},
					}),
				}),
			};
			return fn(tx);
		},
	};
});

import { markEnvironmentDestroyedAction } from "@/app/server/actions/missing-cluster";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ENV = "22222222-2222-4222-8222-222222222222";
const ACTOR = { userId: "user-1", orgId: "org-1", credential: "session" };
const SCANNED = "2026-11-09T00:00:00.000Z";

/** The environment as the action re-reads it, with `observation`. */
function observed(observation: unknown, projectId = PROJECT) {
	return {
		environmentId: ENV,
		environmentName: "production",
		projectId,
		projectName: "shop",
		status: "ACTIVE",
		observation,
	};
}

const MISSING = { kind: "missing", source: "drift", observedAt: SCANNED, deleted: ["aws_eks_cluster.main"] };

const dialect = new PgDialect();

/** Whether a recorded write's target is a drizzle table (every write here is). */
function isTable(t: unknown): t is Table {
	return t === projectEnvironments || t === projectCluster || t === projectAddons || t === projectDatabases ||
		t === projectCaches || t === projectQueues || t === projectIacSources;
}

/** Whether a recorded predicate is drizzle SQL. */
function isSql(w: unknown): w is SQL {
	return typeof w === "object" && w !== null && "queryChunks" in w;
}

/** Each write as `table → status`, in order (`-` for a write that sets no status). */
function writes(): string[] {
	return m.updates.map((u) => `${isTable(u.table) ? getTableName(u.table) : "?"} → ${String(u.set.status ?? "-")}`);
}

/** The SQL text of the `i`th write's predicate. */
function whereOf(i: number): string {
	const w = m.updates[i]?.where;
	return isSql(w) ? dialect.sqlToQuery(w).sql : "";
}

beforeEach(() => {
	vi.clearAllMocks();
	m.updates = [];
	m.cloud = [{ identityId: "acct-aws", provider: "aws" }];
	m.placed = [{ fabricId: null }];
	m.authorizeDeferred.mockResolvedValue(ACTOR);
	m.transitionEnv.mockResolvedValue(true);
});

describe("markEnvironmentDestroyedAction", () => {
	it("asks the environment destroy's permission on the project", async () => {
		m.readEnvironmentObservation.mockResolvedValue(observed(MISSING));
		await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });
		expect(m.authorizeDeferred).toHaveBeenCalledWith("destroy", { type: "project", id: PROJECT });
		expect(m.readEnvironmentObservation).toHaveBeenCalledWith("org-1", ENV);
	});

	it("marks the environment and its cluster rows DESTROYED, and records the actor and the evidence", async () => {
		m.readEnvironmentObservation.mockResolvedValue(observed(MISSING));

		const result = await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(result).toEqual({ ok: true, data: { environmentId: ENV } });
		expect(m.transitionEnv).toHaveBeenCalledWith(expect.anything(), ENV, "markDestroyed", null, {
			orgId: "org-1",
			projectId: PROJECT,
			silent: true,
		});
		expect(writes().slice(0, 3)).toEqual([
			"project_environments → -",
			"project_cluster → DESTROYED",
			"project_addons → DESTROYED",
		]);
		expect(m.recordActivity).toHaveBeenCalledWith(
			ACTOR,
			"mark_destroyed",
			{ type: "environment", id: ENV },
			{
				resourceName: "shop / production",
				reason: `Recorded as destroyed without a cloud call. Evidence: Drift scan at ${SCANNED} found deleted: aws_eks_cluster.main`,
			},
		);
		expect(m.emitActionEvent).toHaveBeenCalledWith(ACTOR, "destroy", { type: "project", id: PROJECT }, true);
	});

	it.each([
		["reported", { kind: "reported", observedAt: SCANNED, source: "probe", fresh: true }],
		["unreachable", { kind: "unreachable", observedAt: SCANNED, message: "timeout" }],
	])("refuses when the cluster is %s, not missing — and writes nothing", async (_, observation) => {
		m.readEnvironmentObservation.mockResolvedValue(observed(observation));

		const result = await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe("conflict");
			expect("message" in result.error ? result.error.message : "").toMatch(/no longer shows this cluster missing/);
		}
		expect(m.transitionEnv).not.toHaveBeenCalled();
		expect(m.updates).toEqual([]);
		expect(m.recordActivity).not.toHaveBeenCalled();
	});

	it("refuses while a job is in flight: the CAS did not move, so neither the cluster nor the log is written", async () => {
		m.readEnvironmentObservation.mockResolvedValue(observed(MISSING));
		m.transitionEnv.mockResolvedValue(false);

		const result = await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("conflict");
		expect(m.updates).toEqual([]);
		expect(m.recordActivity).not.toHaveBeenCalled();
	});

	it("is not-found for an environment of another project, or not in the actor's org", async () => {
		m.readEnvironmentObservation.mockResolvedValue(observed(MISSING, "33333333-3333-4333-8333-333333333333"));
		const other = await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });
		expect(other.ok ? null : other.error.kind).toBe("not-found");

		m.readEnvironmentObservation.mockResolvedValue(null);
		const foreign = await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });
		expect(foreign.ok ? null : foreign.error.kind).toBe("not-found");
		expect(m.transitionEnv).not.toHaveBeenCalled();
	});

	it("a denied permission is forbidden, and nothing is read", async () => {
		m.authorizeDeferred.mockRejectedValue(new ForbiddenError("destroy", { type: "project", id: PROJECT }, "no grant"));
		const result = await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });
		expect(result.ok ? null : result.error.kind).toBe("forbidden");
		expect(m.readEnvironmentObservation).not.toHaveBeenCalled();
	});

	it("rejects input that is not a project and an environment id before anything runs", async () => {
		const result = await markEnvironmentDestroyedAction({ projectId: "nope", environmentId: ENV });
		expect(result.ok ? null : result.error.kind).toBe("validation");
		expect(m.authorizeDeferred).not.toHaveBeenCalled();
	});
});

describe("markEnvironmentDestroyedAction · the environment's other components (#9466)", () => {
	beforeEach(() => {
		m.readEnvironmentObservation.mockResolvedValue(observed(MISSING));
	});

	it("on a cloud with managed data services, flags the databases, caches and queues FAILED and records none DESTROYED", async () => {
		await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(writes()).toEqual([
			"project_environments → -",
			"project_cluster → DESTROYED",
			"project_addons → DESTROYED",
			"project_databases → FAILED",
			"project_caches → FAILED",
			"project_queues → FAILED",
		]);
		for (const u of m.updates.slice(3)) expect(u.set.status_message).toBe(MANAGED_MAY_STILL_EXIST);
		// Only rows that still claim to exist are flagged: PENDING, DESTROYED and an existing FAILED keep theirs.
		for (const i of [3, 4, 5]) expect(whereOf(i)).toMatch(/"status" in \(\$\d+, \$\d+, \$\d+, \$\d+\)/);
		expect(MANAGED_MAY_STILL_EXIST).toMatch(/may still exist/);
	});

	it("on a compute-only cloud, records the in-cluster databases, caches and queues DESTROYED, then flags what is left", async () => {
		m.cloud = [{ identityId: "acct-hetzner", provider: "hetzner" }];

		await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(writes()).toEqual([
			"project_environments → -",
			"project_cluster → DESTROYED",
			"project_addons → DESTROYED",
			"project_databases → DESTROYED",
			"project_caches → DESTROYED",
			"project_queues → DESTROYED",
			"project_databases → FAILED",
			"project_caches → FAILED",
			"project_queues → FAILED",
		]);
		// The DESTROYED writes reach only rows on the project's own account (or inheriting it): a row
		// placed on another account is a managed service somewhere else and falls to the FAILED write.
		for (const i of [3, 4, 5]) expect(whereOf(i)).toMatch(/"cloud_identity_id" is null or .*"cloud_identity_id" = \$/);
	});

	it("an unreadable cloud account is treated as managed: nothing but the cluster and add-ons is recorded DESTROYED", async () => {
		m.cloud = [];

		await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(writes().filter((w) => w.endsWith("DESTROYED"))).toEqual(["project_cluster → DESTROYED", "project_addons → DESTROYED"]);
	});

	it("flags a BYO IaC module on the environment's Fabric FAILED, and keeps its deployed commit", async () => {
		m.placed = [{ fabricId: "fabric-1" }];

		await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		const byo = m.updates.find((u) => u.table === projectIacSources);
		expect(byo?.set).toMatchObject({ status: "FAILED", status_message: BYO_MODULE_MAY_STILL_EXIST });
		expect(byo?.set).not.toHaveProperty("deployed_commit_sha");
	});

	it("writes no component when the CAS refuses", async () => {
		m.transitionEnv.mockResolvedValue(false);

		await markEnvironmentDestroyedAction({ projectId: PROJECT, environmentId: ENV });

		expect(m.updates).toEqual([]);
	});
});
