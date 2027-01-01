// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#10694, A-37, GP-X-12): the design write path against real Postgres.
//
//   (1) components keep their id across a no-op save, an edit, a reorder and an explicit rename —
//       no delete-and-reinsert;
//   (2) `public` and `hostname` survive a rename;
//   (3) a removed component's dependants behave as the foreign keys say (a deployment's service_id is
//       set NULL, the service's bindings go with it) while a kept component's dependants still point
//       at it;
//   (4) PROPERTY: after a save, every column of every component table (except id, created_at,
//       updated_at) holds exactly what delete-and-reinsert would have written — a value the design
//       cleared is not resurrected, and an output a deploy wrote is reset as before;
//   (5) ACCEPTANCE: three design changes through the real write action, as the dock, MCP and the CLI
//       make them, give the environment's Design history three entries with actor, approval and a
//       structural diff from audit_log.changes, and one `design.changed` event each; a no-op save
//       gives none;
//   (6) tenancy: a caller from another organization — or the same person acting in another
//       organization — reads no entry;
//   (7) no secret value reaches audit_log;
//   (8)/(9) CONCURRENCY: two saves of one environment at once — through the writer and through the
//       action — both succeed, serialize, and leave exactly one design: no duplicate row, no lost
//       component, no deadlock.
//
// Stubbed: the PDP guard (its own suites pin it) and the after-commit Activity writer (asserted as
// called); the write, the reconcile, row-level security and the read are real.

import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { describeIfDb } from "./db";

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorize: vi.fn(),
	authorizeDeferred: vi.fn(),
}));
vi.mock("@/lib/authz/activity", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/activity")>()),
	recordAllowed: vi.fn(),
}));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));

import type { CreateProjectInput } from "@/app/server/actions/projects";
import { updateProjectDesign } from "@/app/server/actions/projects";
import { recordAllowed } from "@/lib/authz/activity";
import { authorize, authorizeDeferred } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	auditLog,
	clusterAdmins,
	deployments,
	projectCaches,
	projectCluster,
	projectContainerRegistries,
	projectDatabases,
	projectDns,
	projectEnvironments,
	projectHelmRegistries,
	projectNetwork,
	projectNosqlTables,
	projectQueues,
	projectRepositories,
	projectSecrets,
	projectServices,
	projectSourceRepos,
	projectStorageBuckets,
	projectTopics,
	projects,
	serviceBindings,
	topicSubscriptions,
} from "@/lib/db/schema";
import { readDesignHistoryPage } from "@/lib/design-history/read";
import { activityReadScopeOf } from "@/lib/queries/activity";
import { writeComponents } from "@/lib/projects/write-components";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const USER = randomUUID();
const STRANGER = randomUUID();
const PROJ = randomUUID();
/** The environment the reconcile tests write. */
const ENV = randomUUID();
/** Property test: written D1 then D2. */
const ENV_RESAVED = randomUUID();
/** Property test: written D2 once, as delete-and-reinsert would have left it. */
const ENV_FRESH = randomUUID();
/** The acceptance environment. */
const ENV_HISTORY = randomUUID();
/** The concurrency environment. */
const ENV_CONCURRENT = randomUUID();
const CANARY = "canary-design-history-s3cr3t";

const image = { kind: "image" as const, image: "nginx:1.27" };

/** A design with the given services (and nothing else beyond the singletons). */
function designWith(services: NonNullable<CreateProjectInput["services"]>, extra: Partial<CreateProjectInput> = {}): CreateProjectInput {
	return {
		project: { project_name: `p-${PROJ}`, environment_stage: "production", region: "eu-central-1", iac_version: "1.0" },
		network: { provision_network: true, cidr_block: "10.0.0.0/16" },
		cluster: { cluster_version: "1.32", instance_types: ["t3.medium"], node_min_size: 2, node_max_size: 5, node_desired_size: 2 },
		dns: { enabled: true, domain_name: "example.com" },
		repositories: {},
		services,
		...extra,
	};
}

/** Saves `design` into `environmentId` through the real writer, in one transaction. */
async function save(environmentId: string, design: CreateProjectInput, renames: Parameters<typeof writeComponents>[4] = {}) {
	return getServiceDb().transaction((tx) => writeComponents(tx, PROJ, environmentId, design, renames));
}

/** The environment's service ids by name. */
async function serviceIds(environmentId: string): Promise<Map<string, string>> {
	const rows = await getServiceDb()
		.select({ id: projectServices.id, name: projectServices.name })
		.from(projectServices)
		.where(and(eq(projectServices.project_id, PROJ), eq(projectServices.environment_id, environmentId)));
	return new Map(rows.map((r) => [r.name, r.id]));
}

/** An actor of ORG bound with `credential`. */
function actorOf(credential: Actor["credential"], extra: Partial<Actor> = {}): Actor {
	return { userId: USER, orgId: ORG, credential, ...extra };
}

describeIfDb("the design write path — stable component ids and the Design history", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(projects).values({ id: PROJ, org_id: ORG, user_id: USER, project_name: `p-${PROJ}`, region: "eu-central-1", iac_version: "1.0" });
		await db.insert(projectEnvironments).values([
			{ id: ENV, project_id: PROJ, user_id: USER, name: "production", is_default: true },
			{ id: ENV_RESAVED, project_id: PROJ, user_id: USER, name: "resaved" },
			{ id: ENV_FRESH, project_id: PROJ, user_id: USER, name: "fresh" },
			{ id: ENV_HISTORY, project_id: PROJ, user_id: USER, name: "history" },
			{ id: ENV_CONCURRENT, project_id: PROJ, user_id: USER, name: "concurrent" },
		]);
	});

	afterAll(async () => {
		await getServiceDb().delete(projects).where(eq(projects.id, PROJ));
	});

	beforeEach(() => {
		vi.mocked(recordAllowed).mockClear();
	});

	it("(1) components keep their id across a no-op save, an edit, a reorder and a rename", async () => {
		await save(ENV, designWith([{ name: "api", source: image }, { name: "worker", source: image }], { databases: [{ name: "orders", engine: "postgres" }] }));
		const first = await serviceIds(ENV);
		const [db1] = await getServiceDb().select({ id: projectDatabases.id }).from(projectDatabases).where(eq(projectDatabases.environment_id, ENV));
		const [cluster1] = await getServiceDb().select({ id: projectCluster.id }).from(projectCluster).where(eq(projectCluster.environment_id, ENV));

		// no-op
		await save(ENV, designWith([{ name: "api", source: image }, { name: "worker", source: image }], { databases: [{ name: "orders", engine: "postgres" }] }));
		expect(await serviceIds(ENV)).toEqual(first);
		const [db2] = await getServiceDb().select({ id: projectDatabases.id }).from(projectDatabases).where(eq(projectDatabases.environment_id, ENV));
		const [cluster2] = await getServiceDb().select({ id: projectCluster.id }).from(projectCluster).where(eq(projectCluster.environment_id, ENV));
		expect(db2?.id).toBe(db1?.id);
		expect(cluster2?.id).toBe(cluster1?.id);

		// edit
		await save(ENV, designWith([{ name: "api", source: image, replicas: 3 }, { name: "worker", source: image }], { databases: [{ name: "orders", engine: "postgres", storage_gb: 50 }] }));
		expect(await serviceIds(ENV)).toEqual(first);

		// reorder
		await save(ENV, designWith([{ name: "worker", source: image }, { name: "api", source: image, replicas: 3 }], { databases: [{ name: "orders", engine: "postgres", storage_gb: 50 }] }));
		expect(await serviceIds(ENV)).toEqual(first);

		// rename, said explicitly
		await save(
			ENV,
			designWith([{ name: "worker", source: image }, { name: "storefront", source: image, replicas: 3 }], { databases: [{ name: "orders", engine: "postgres", storage_gb: 50 }] }),
			{ renames: [{ kind: "services", from: "api", to: "storefront" }] },
		);
		const renamed = await serviceIds(ENV);
		expect(renamed.get("storefront")).toBe(first.get("api"));
		expect(renamed.has("api")).toBe(false);
		expect(renamed.get("worker")).toBe(first.get("worker"));
	});

	it("(2) public and hostname survive a rename, and a rename retried is a no-op", async () => {
		await save(ENV, designWith([{ name: "shop", source: image, public: true, hostname: "store" }]));
		const before = await serviceIds(ENV);
		const renames = { renames: [{ kind: "services" as const, from: "shop", to: "storefront" }] };
		// The design as a surface that does not carry exposure writes it: no `public`, no `hostname`.
		await save(ENV, designWith([{ name: "storefront", source: image }]), renames);
		await save(ENV, designWith([{ name: "storefront", source: image }]), renames);
		const [row] = await getServiceDb()
			.select({ id: projectServices.id, public: projectServices.public, hostname: projectServices.hostname })
			.from(projectServices)
			.where(and(eq(projectServices.environment_id, ENV), eq(projectServices.name, "storefront")));
		expect(row).toEqual({ id: before.get("shop"), public: true, hostname: "store" });

		// The same change with no rename said is a removal and a new, private service.
		await save(ENV, designWith([{ name: "shopfront", source: image }]));
		const [fresh] = await getServiceDb()
			.select({ id: projectServices.id, public: projectServices.public, hostname: projectServices.hostname })
			.from(projectServices)
			.where(and(eq(projectServices.environment_id, ENV), eq(projectServices.name, "shopfront")));
		expect(fresh?.public).toBe(false);
		expect(fresh?.hostname).toBeNull();
		expect(fresh?.id).not.toBe(before.get("shop"));
	});

	it("(3) a removed component's dependants behave as the foreign keys say; a kept one's still point at it", async () => {
		const binding = [{ target: { kind: "database" as const, name: "orders" }, inject: [{ env: "DATABASE_URL", from: "endpoint" as const }] }];
		await save(
			ENV,
			designWith([{ name: "api", source: image, bindings: binding }, { name: "gone", source: image, bindings: binding }], { databases: [{ name: "orders", engine: "postgres" }] }),
		);
		const ids = await serviceIds(ENV);
		const unit = (name: string, serviceId: string | undefined) => ({
			project_id: PROJ,
			environment_id: ENV,
			service_id: serviceId,
			kind: "service" as const,
			name,
			engine: "argocd",
			engine_namespace: "argocd",
			engine_name: `${name}-${ENV.slice(0, 8)}`,
			source_repo_url: "https://example.com/repo.git",
			source_path: name,
			target_revision: "main",
			destination_namespace: "default",
			auto_sync: true,
			self_heal: true,
			prune: true,
		});
		await getServiceDb().insert(deployments).values([unit("api", ids.get("api")), unit("gone", ids.get("gone"))]);

		await save(ENV, designWith([{ name: "api", source: image, bindings: binding }], { databases: [{ name: "orders", engine: "postgres" }] }));

		const units = await getServiceDb()
			.select({ name: deployments.name, service_id: deployments.service_id })
			.from(deployments)
			.where(eq(deployments.environment_id, ENV))
			.orderBy(asc(deployments.name));
		expect(units).toEqual([
			{ name: "api", service_id: ids.get("api") },
			{ name: "gone", service_id: null },
		]);
		const bound = await getServiceDb().select({ service_id: serviceBindings.service_id }).from(serviceBindings).where(sql`${serviceBindings.service_id} in (${ids.get("api") ?? ""}::uuid, ${ids.get("gone") ?? ""}::uuid)`);
		expect(bound).toEqual([{ service_id: ids.get("api") }]);
		await getServiceDb().delete(deployments).where(eq(deployments.environment_id, ENV));
	});

	it("(4) PROPERTY: after a save every column equals what delete-and-reinsert wrote, on every component table", async () => {
		// D1 sets a non-default value on every table; D2 clears most of them.
		const d1: CreateProjectInput = designWith(
			[{ name: "api", source: image, replicas: 5, schedule: null, env: [{ name: "MODE", value: "a" }], ports: [{ name: "http", container_port: 8080 }], public: true, hostname: "api" }],
			{
				network: { provision_network: false, cidr_block: "10.9.0.0/16", single_nat_gateway: false, subnet_ids: ["subnet-1"] },
				cluster: { cluster_version: "1.31", instance_types: ["t3.large"], node_min_size: 3, node_max_size: 9, node_desired_size: 4, node_disk_size_gb: 80, cluster_admins: [{ username: "ops", groups: ["admins"] }] },
				dns: { enabled: true, domain_name: "d1.example.com", managed_certificate: true, waf_enabled: true },
				repositories: { apps_destination_repo: "https://example.com/apps.git", apps_path: "envs/d1" },
				source_repos: [{ repo_url: "https://example.com/src.git", scan_path: "svc", ref: "release" }],
				databases: [{ name: "orders", engine: "postgres", storage_gb: 100, backup_retention_days: 30, iam_auth: true }],
				caches: [{ name: "sessions", engine: "redis", memory_gb: 4, multi_az: true }],
				queues: [{ name: "jobs", ordered: true, visibility_timeout: 60 }],
				topics: [{ name: "events", subscriptions: [{ protocol: "https", endpoint: "https://example.com/hook" }] }],
				nosql_tables: [{ name: "carts", partition_key: "id", sort_key: "ts", point_in_time_recovery: false }],
				secrets: [{ name: "token", generate: false, length: 64 }],
				storage_buckets: [{ name: "assets", versioning: true, cors_origins: ["https://example.com"] }],
				container_registries: [{ name: "images", immutable_tags: true }],
				helm_registries: [{ name: "charts", provider: "oci" }],
			},
		);
		// `public`/`hostname` are said explicitly: left out, they are CARRIED from the stored row (#10856),
		// which a fresh environment has none of — the one deliberate difference from delete-and-reinsert.
		const d2: CreateProjectInput = designWith([{ name: "api", source: image, public: false, hostname: null }], {
			network: { provision_network: true },
			cluster: { cluster_version: "1.32", instance_types: [] },
			dns: { enabled: false },
			repositories: {},
			source_repos: [{ repo_url: "https://example.com/src.git", scan_path: "svc" }],
			databases: [{ name: "orders" }],
			caches: [{ name: "sessions" }],
			queues: [{ name: "jobs" }],
			topics: [{ name: "events" }],
			nosql_tables: [{ name: "carts", partition_key: "id" }],
			secrets: [{ name: "token" }],
			storage_buckets: [{ name: "assets" }],
			container_registries: [{ name: "images" }],
			helm_registries: [{ name: "charts" }],
		});
		await save(ENV_RESAVED, d1);
		// A deploy wrote its outputs back in between: the save must reset them, as delete-and-reinsert did.
		await getServiceDb().update(projectDatabases).set({ status: "ACTIVE", endpoint: "db.internal", provider_outputs: { arn: "x" } }).where(eq(projectDatabases.environment_id, ENV_RESAVED));
		await getServiceDb().update(projectServices).set({ status: "ACTIVE", resolved_image: "nginx@sha256:1" }).where(eq(projectServices.environment_id, ENV_RESAVED));
		await getServiceDb().update(projectCluster).set({ cluster_endpoint: "https://k8s", argocd_url: "https://argo" }).where(eq(projectCluster.environment_id, ENV_RESAVED));
		await save(ENV_RESAVED, d2);
		await save(ENV_FRESH, d2);

		const IGNORED = new Set(["id", "environment_id", "created_at", "updated_at"]);
		/** Every row of `table` in `environmentId`, without the ignored columns, ordered by identity. */
		const rowsOf = async (
			table:
				| typeof projectNetwork
				| typeof projectCluster
				| typeof projectDns
				| typeof projectRepositories
				| typeof projectSourceRepos
				| typeof projectDatabases
				| typeof projectCaches
				| typeof projectQueues
				| typeof projectTopics
				| typeof projectNosqlTables
				| typeof projectSecrets
				| typeof projectStorageBuckets
				| typeof projectContainerRegistries
				| typeof projectHelmRegistries
				| typeof projectServices,
			environmentId: string,
		) => {
			const rows = await getServiceDb().select().from(table).where(and(eq(table.project_id, PROJ), eq(table.environment_id, environmentId)));
			return rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !IGNORED.has(k)))).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
		};
		const tables = [
			projectNetwork,
			projectCluster,
			projectDns,
			projectRepositories,
			projectSourceRepos,
			projectDatabases,
			projectCaches,
			projectQueues,
			projectTopics,
			projectNosqlTables,
			projectSecrets,
			projectStorageBuckets,
			projectContainerRegistries,
			projectHelmRegistries,
			projectServices,
		];
		for (const table of tables) {
			const resaved = await rowsOf(table, ENV_RESAVED);
			expect(resaved.length, "every table holds a row").toBeGreaterThan(0);
			expect(resaved).toEqual(await rowsOf(table, ENV_FRESH));
		}

		// The normalized children are rewritten to exactly D2's too: none.
		const [cluster] = await getServiceDb().select({ id: projectCluster.id }).from(projectCluster).where(eq(projectCluster.environment_id, ENV_RESAVED));
		expect(await getServiceDb().select().from(clusterAdmins).where(eq(clusterAdmins.cluster_id, cluster?.id ?? ""))).toEqual([]);
		const [topic] = await getServiceDb().select({ id: projectTopics.id }).from(projectTopics).where(eq(projectTopics.environment_id, ENV_RESAVED));
		expect(await getServiceDb().select().from(topicSubscriptions).where(eq(topicSubscriptions.topic_id, topic?.id ?? ""))).toEqual([]);
	});

	it("(5) ACCEPTANCE: dock, MCP and CLI changes give three Design history entries with actor, approval and diff", async () => {
		const dock = actorOf("session");
		const mcp = actorOf("agent_oauth", { credentialRef: "claude-code-client" });
		const cli = actorOf("session"); // a CLI device login is bound as a plain session
		const designOf = (replicas: number, extra: Partial<CreateProjectInput> = {}) =>
			designWith([{ name: "api", source: image, replicas, env: [{ name: "API_TOKEN_VALUE_HOLDER", value: CANARY }] }], extra);

		vi.mocked(authorizeDeferred).mockResolvedValue(dock);
		vi.mocked(authorize).mockResolvedValue(dock);
		await updateProjectDesign(PROJ, ENV_HISTORY, designOf(2), { surface: "console" });
		vi.mocked(authorizeDeferred).mockResolvedValue(mcp);
		vi.mocked(authorize).mockResolvedValue(mcp);
		await updateProjectDesign(PROJ, ENV_HISTORY, designOf(3), { surface: "mcp", idempotencyKey: "a".repeat(64) });
		vi.mocked(authorizeDeferred).mockResolvedValue(cli);
		vi.mocked(authorize).mockResolvedValue(cli);
		await updateProjectDesign(PROJ, ENV_HISTORY, designOf(3, { databases: [{ name: "orders", engine: "postgres" }] }), { surface: "cli" });
		// A no-op save moves the revision but is not a change.
		await updateProjectDesign(PROJ, ENV_HISTORY, designOf(3, { databases: [{ name: "orders", engine: "postgres" }] }), { surface: "cli" });

		const page = await readDesignHistoryPage(dock, { projectId: PROJ, environmentId: ENV_HISTORY, limit: 10 });
		expect(page.rows).toHaveLength(3);
		const [third, second, first] = page.rows;
		for (const entry of page.rows) {
			expect(entry.personId).toBe(USER);
			expect(entry.design.environment_id).toBe(ENV_HISTORY);
			expect(entry.design.approval_id).toBeNull();
		}
		expect([first?.design.surface, second?.design.surface, third?.design.surface]).toEqual(["console", "mcp", "cli"]);
		expect(first?.design.actor).toEqual({ kind: "person", via: null, credential_ref: null });
		expect(second?.design.actor).toEqual({ kind: "agent", via: "mcp", credential_ref: "claude-code-client" });

		// The structural diff: the first save added the components, the second changed one field, the
		// third added a database.
		expect(first?.design.components.some((c) => c.kind === "services" && c.op === "added" && c.name === "api")).toBe(true);
		const apiId = (await serviceIds(ENV_HISTORY)).get("api");
		expect(second?.design.components).toEqual([{ kind: "services", id: apiId, name: "api", op: "changed", fields: [{ field: "replicas", from: 2, to: 3 }] }]);
		expect(third?.design.components.map((c) => [c.kind, c.name, c.op])).toEqual([["databases", "orders", "added"]]);

		// One `design.changed` after each committed change, none for the no-op.
		const calls = vi.mocked(recordAllowed).mock.calls.filter((c) => c[3]?.recordAs === "design.changed");
		expect(calls).toHaveLength(3);
		expect(calls.map((c) => c[3]?.place?.environmentId)).toEqual([ENV_HISTORY, ENV_HISTORY, ENV_HISTORY]);

		// Paged: one per page, newest first, then the rest.
		const p1 = await readDesignHistoryPage(dock, { projectId: PROJ, environmentId: ENV_HISTORY, limit: 1 });
		expect(p1.rows.map((r) => r.id)).toEqual([third?.id]);
		expect(p1.nextCursor).not.toBeNull();

		// (7) The env value rode through three saves; not one byte of it is in audit_log.
		const audit = await getServiceDb().select({ changes: sql<string>`${auditLog.changes}::text` }).from(auditLog).where(eq(auditLog.project_id, PROJ));
		expect(audit.length).toBeGreaterThan(0);
		for (const row of audit) expect(row.changes).not.toContain(CANARY);
	});

	it("(6) tenancy: another organization's caller, or the same person in another organization, reads nothing", async () => {
		const stranger: Actor = { userId: STRANGER, orgId: OTHER_ORG, credential: "session" };
		const samePersonElsewhere: Actor = { userId: USER, orgId: OTHER_ORG, credential: "session" };
		expect((await readDesignHistoryPage(stranger, { projectId: PROJ, environmentId: ENV_HISTORY, limit: 10 })).rows).toEqual([]);
		expect((await readDesignHistoryPage(samePersonElsewhere, { projectId: PROJ, environmentId: ENV_HISTORY, limit: 10 })).rows).toEqual([]);
		// The positive control: the owning organization does read them.
		expect((await readDesignHistoryPage(actorOf("session"), { projectId: PROJ, environmentId: ENV_HISTORY, limit: 10 })).rows.length).toBe(3);
	});

	it("(6b) the history read is clamped to the plan's Activity retention, whatever the caller asks", async () => {
		const actor = actorOf("session");
		const days = (await activityReadScopeOf(actor)).retentionDays;
		// As of now the three entries are inside the window.
		expect((await readDesignHistoryPage(actor, { projectId: PROJ, environmentId: ENV_HISTORY, limit: 10 }, new Date())).rows.length).toBe(3);
		// As of one day past the window, they are older than the plan may read: nothing comes back.
		const later = new Date(Date.now() + (days + 1) * 86_400_000);
		expect((await readDesignHistoryPage(actor, { projectId: PROJ, environmentId: ENV_HISTORY, limit: 10 }, later)).rows).toEqual([]);
	});

	it("(8) CONCURRENCY: two saves of one environment at once serialize — no duplicate, no lost component, no deadlock", async () => {
		await save(ENV_CONCURRENT, designWith([{ name: "shared", source: image }, { name: "x", source: image }]));
		const sharedId = (await serviceIds(ENV_CONCURRENT)).get("shared");

		for (let round = 0; round < 5; round++) {
			const a = designWith([{ name: "shared", source: image, replicas: 2 }, { name: "x", source: image }, { name: `a${round}`, source: image }]);
			const b = designWith([{ name: "shared", source: image, replicas: 4 }, { name: "y", source: image }, { name: `b${round}`, source: image }]);
			const outcomes = await Promise.allSettled([save(ENV_CONCURRENT, a), save(ENV_CONCURRENT, b)]);
			expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);

			// The environment holds exactly ONE of the two designs — whichever committed last — whole.
			const rows = await getServiceDb()
				.select({ id: projectServices.id, name: projectServices.name, replicas: projectServices.replicas })
				.from(projectServices)
				.where(eq(projectServices.environment_id, ENV_CONCURRENT));
			const names = rows.map((r) => r.name).sort();
			expect([["a" + round, "shared", "x"].sort(), ["b" + round, "shared", "y"].sort()]).toContainEqual(names);
			expect(new Set(names).size).toBe(names.length);
			const shared = rows.find((r) => r.name === "shared");
			expect(shared?.id).toBe(sharedId);
			expect(shared?.replicas).toBe(names.includes("x") ? 2 : 4);
			// Singletons stay single.
			const clusters = await getServiceDb().select({ id: projectCluster.id }).from(projectCluster).where(eq(projectCluster.environment_id, ENV_CONCURRENT));
			expect(clusters).toHaveLength(1);
		}

		// Two identical saves at once: the same ids, one row each.
		const same = designWith([{ name: "shared", source: image }, { name: "x", source: image }]);
		await Promise.all([save(ENV_CONCURRENT, same), save(ENV_CONCURRENT, same)]);
		const after = await serviceIds(ENV_CONCURRENT);
		expect([...after.keys()].sort()).toEqual(["shared", "x"]);
		expect(after.get("shared")).toBe(sharedId);
	});

	it("(9) CONCURRENCY: two design writes through the action at once both land, one after the other", async () => {
		vi.mocked(authorizeDeferred).mockResolvedValue(actorOf("session"));
		vi.mocked(authorize).mockResolvedValue(actorOf("session"));
		const outcomes = await Promise.allSettled([
			updateProjectDesign(PROJ, ENV_CONCURRENT, designWith([{ name: "shared", source: image, replicas: 6 }]), { surface: "console" }),
			updateProjectDesign(PROJ, ENV_CONCURRENT, designWith([{ name: "shared", source: image, replicas: 7 }]), { surface: "cli" }),
		]);
		expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
		const rows = await getServiceDb()
			.select({ name: projectServices.name, replicas: projectServices.replicas })
			.from(projectServices)
			.where(eq(projectServices.environment_id, ENV_CONCURRENT));
		expect(rows).toHaveLength(1);
		expect([6, 7]).toContain(rows[0]?.replicas);
	});
});
