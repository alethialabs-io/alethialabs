// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #6122: the clusters read procedures. Tenancy (address beats session, a non-member is a 404, another
// org's cluster is never served) is proved for every procedure by tests/integration/rpc-tenancy.*;
// WHICH clusters count is proved against Postgres by tests/integration/usage-counts.test.ts. This file
// pins the wiring with only the transaction faked:
//   · `project:view` is enforced before anything is read;
//   · the list follows project visibility: its WHERE is the org predicate FIRST, then
//     `project_cluster.project_id` among the projects the caller may view (the PDP's deny-aware set,
//     `cliViewableProjectIds` — the set the CLI's cluster list filters on), then the managed-cluster
//     definition. Asserted on the RENDERED SQL, the text postgres receives. That the PDP's set leaves
//     out a project-scoped deny is driven against the real engine in
//     tests/integration/console-project-bound.test.ts;
//   · each cluster carries the SAME kubeconfig object the CLI route serves (#5250), keyed on its own
//     owning environment, and its data services are that environment's — not the project's default's;
//   · the page's list adds, per cluster, the download permission (`cluster:access_readonly`, asked only
//     of clusters with an endpoint, fail-closed) and the classification chips (only with `org:view`).

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	/** Results handed out per `select()` call, in order. */
	results: [] as unknown[][],
	selects: 0,
	/** The columns each `select()` named, in order (the second argument of `selectDistinctOn`). */
	columns: [] as string[][],
	/** The PDP's answers, by `action:type:id`. A missing key is allowed; "throw" rejects. */
	decisions: new Map<string, boolean | "throw">(),
	can: [] as string[],
	enforced: [] as string[],
	chipIds: [] as string[][],
	/** The size of each bulkCheck call. */
	bulk: [] as number[],
	/** The projects the caller may view, as the PDP's deny-aware set answers it. */
	viewable: [] as string[],
	/** How many times that set was asked for. */
	viewableAsked: 0,
	/** Every `where(...)` argument, in order; the first is the base list's. */
	wheres: [] as unknown[],
	/** The latest drift scan per environment id (#6736). */
	drift: new Map<string, { scannedAt: string; details: { address: string; type: string; kind: "modified" | "deleted" | "other" }[] }>(),
	/** The environment ids and org the evidence was asked for. */
	evidenceAsked: [] as { orgId: string; ids: readonly string[] }[],
	/** The version read-backs per environment id (#10669). */
	versions: new Map<string, ReadbackPair>(),
}));

import type { ReadbackPair } from "@/lib/clusters/version-readback";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		enforce: async (_actor: unknown, action: string, ref: { type: string }) => {
			h.enforced.push(`${action}:${ref.type}`);
			if (h.decisions.get(`${action}:${ref.type}:`) === false) {
				const { ForbiddenError } = await import("@/lib/authz/types");
				throw new ForbiddenError("view", { type: "project" }, "no_grant");
			}
		},
		can: async (_actor: unknown, action: string, ref: { type: string; id?: string }) => {
			const key = `${action}:${ref.type}:${ref.id ?? ""}`;
			h.can.push(key);
			const d = h.decisions.get(key);
			if (d === "throw") throw new Error("pdp down");
			return { allowed: d !== false };
		},
		bulkCheck: async (_actor: unknown, checks: { action: string; resource: { type: string; id?: string } }[]) => {
			h.bulk.push(checks.length);
			return checks.map(({ action, resource }) => {
				const key = `${action}:${resource.type}:${resource.id ?? ""}`;
				h.can.push(key);
				if (h.decisions.get(key) === "throw") throw new Error("pdp down");
				return { allowed: h.decisions.get(key) !== false };
			});
		},
	}),
}));
vi.mock("@/lib/cli/project-access", () => ({
	cliViewableProjectIds: async () => {
		h.viewableAsked += 1;
		return h.viewable;
	},
}));
vi.mock("@/lib/db", () => ({
	withActorScope: (_actor: unknown, fn: (tx: unknown) => unknown) => fn(fakeTx()),
}));
vi.mock("@/lib/clusters/observed-evidence", () => ({
	readClusterEvidence: async (orgId: string, ids: readonly string[]) => {
		h.evidenceAsked.push({ orgId, ids });
		return { drift: h.drift, probes: new Map(), versions: h.versions };
	},
}));
vi.mock("@/lib/queries/classification", () => ({
	assignmentsForKind: async (_tx: unknown, _kind: string, ids: string[]) => {
		h.chipIds.push(ids);
		return new Map([[ids[0], [{ value_id: "v1", value: "pci" }]]]);
	},
}));

/** A drizzle-shaped thenable fake: every builder method chains, awaiting yields the next result. */
function fakeTx() {
	const select = fakeSelect;
	// `selectDistinctOn` is the same builder with a `distinct on` in front; the last-run read uses it.
	return { select, selectDistinctOn: select };
}

/** One select on the fake: every builder method chains, awaiting yields the next scripted result. */
function fakeSelect(...args: unknown[]) {
	const fields = args.find((a) => a !== null && typeof a === "object" && !Array.isArray(a));
	h.columns.push(fields ? Object.keys(fields) : []);
	const rows = h.results[h.selects] ?? [];
	h.selects += 1;
	const chain = {
		from: () => chain,
		leftJoin: () => chain,
		innerJoin: () => chain,
		where: (w: unknown) => {
			h.wheres.push(w);
			return chain;
		},
		orderBy: () => chain,
		limit: () => Promise.resolve(rows),
		then: (ok: (v: unknown[]) => unknown) => Promise.resolve(rows).then(ok),
	};
	return chain;
}

import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { clustersRouter, readClusterList, readClusters, readClustersPage } from "@/lib/rpc/procedures/clusters";

const ACTOR: Actor = { userId: "u1", orgId: "o1", credential: "session" };

const dialect = new PgDialect();

/** Narrows a captured `where(...)` argument to the drizzle SQL it must be. */
function isSql(x: unknown): x is SQL {
	return typeof x === "object" && x !== null && "queryChunks" in x;
}

/** The base list's WHERE, rendered as postgres receives it, whitespace collapsed. */
function baseWhere(): { sql: string; params: readonly unknown[] } {
	const w = h.wheres[0];
	if (!isSql(w)) throw new Error("the base list read was built with no WHERE");
	const q = dialect.sqlToQuery(w);
	return { sql: q.sql.replace(/\s+/g, " ").trim(), params: q.params };
}

/** One joined base row (one cluster); each test overrides what it is about. */
function baseRow(over: Record<string, unknown>) {
	return {
		id: "p1",
		project_name: "web",
		region: "europe-west3",
		environment_stage: "prod",
		environment_status: "ACTIVE",
		environment_status_since: new Date("2026-11-01T00:00:00Z"),
		environment_tier_stage: "production",
		last_deployed_at: new Date("2026-11-01T00:00:00Z"),
		provider: "gcp",
		account_identity_id: null,
		account_name: null,
		account_id: null,
		instance_types: null,
		node_size: null,
		node_desired_size: 2,
		node_min_size: 2,
		node_max_size: 5,
		node_disk_size_gb: null,
		cluster_monthly_cost: null,
		cluster_id: "c1",
		cluster_created_at: new Date("2026-10-01T00:00:00Z"),
		cluster_environment_id: "e1",
		cluster_name: "gke-euw3-prod-web",
		cluster_endpoint: "https://10.0.0.1",
		cluster_version: "1.30",
		argocd_url: null,
		cluster_status: "ACTIVE",
		dns_domain_name: null,
		dns_enabled: null,
		apps_destination_repo: null,
		...over,
	};
}

/** The kubeconfig read's row for a dedicated GCP environment. */
const GCP_DEPLOY = {
	placementMode: "dedicated",
	provider: "gcp",
	region: "europe-west3-a",
	snapshotPlacement: null,
	gcpProjectId: { value: "acme-prod-123" },
	azureResourceGroup: null,
};

beforeEach(() => {
	h.results = [];
	h.selects = 0;
	h.columns = [];
	h.decisions = new Map();
	h.can = [];
	h.enforced = [];
	h.chipIds = [];
	h.bulk = [];
	h.viewable = ["p1"];
	h.viewableAsked = 0;
	h.wheres = [];
	h.drift = new Map();
	h.evidenceAsked = [];
	h.versions = new Map();
});

describe("readClusters", () => {
	it("enforces project:view before it reads anything, and a refusal reads nothing", async () => {
		h.decisions.set("view:project:", false);
		await expect(readClusters(ACTOR)).rejects.toBeInstanceOf(ForbiddenError);
		expect(h.enforced).toEqual(["view:project"]);
		expect(h.selects).toBe(0);
		expect(h.viewableAsked).toBe(0);
	});

	it("keeps only the clusters of projects the caller may view: org predicate first, then visibility", async () => {
		h.viewable = ["p1", "p2"];
		h.results = [[]];
		await readClusters(ACTOR);
		const { sql, params } = baseWhere();
		// Written out by hand, never rebuilt with the `eq`/`inArray` the procedure uses.
		expect(sql.startsWith('("project_cluster"."org_id" = $1 and "project_cluster"."project_id" in ($2, $3) and (')).toBe(
			true,
		);
		expect(params).toEqual(["o1", "p1", "p2"]);
		expect(h.viewableAsked).toBe(1);
	});

	it("a caller who may view no project lists no cluster", async () => {
		h.viewable = [];
		h.results = [[]];
		expect(await readClusters(ACTOR)).toEqual([]);
		expect(baseWhere().sql.startsWith('("project_cluster"."org_id" = $1 and false and (')).toBe(true);
		expect(baseWhere().params).toEqual(["o1"]);
	});

	it("attaches each cluster's command, built from its own last deploy (#5250)", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		const [c] = await readClusters(ACTOR);
		expect(c.project_cluster.kubeconfig).toEqual({
			command: "alethia cluster kubeconfig gke-euw3-prod-web",
			alternative:
				"gcloud container clusters get-credentials gke-euw3-prod-web --zone europe-west3-a --project acme-prod-123",
			note: null,
		});
		expect(h.enforced).toEqual(["view:project"]);
	});

	it("gives Hetzner the mint, with no cloud alternative (#5322)", async () => {
		h.results = [[baseRow({ provider: "hetzner", cluster_name: "web-prod" })], [], [], []];
		const [c] = await readClusters(ACTOR);
		expect(c.project_cluster.kubeconfig).toEqual({
			command: "alethia cluster kubeconfig web-prod",
			alternative: null,
			note: null,
		});
	});

	it("carries the shared-cluster sentence for a vcluster environment, and no command (#5322)", async () => {
		h.results = [
			[baseRow({})],
			[],
			[],
			[{ ...GCP_DEPLOY, placementMode: "vcluster", snapshotPlacement: "vcluster" }],
		];
		const [c] = await readClusters(ACTOR);
		expect(c.project_cluster.kubeconfig).toEqual({
			command: null,
			alternative: null,
			note: "Kubeconfig mints are not available for an environment placed on a shared cluster.",
		});
	});

	it("is one entry per CLUSTER, each with its own environment's lifecycle and data services", async () => {
		// One project, two environments, each with a dedicated cluster. A still-provisioning cluster has
		// no name yet, so it costs no kubeconfig read.
		h.results = [
			[
				baseRow({}),
				baseRow({
					cluster_id: "c2",
					cluster_environment_id: "e2",
					environment_stage: "staging",
					environment_status: "PROVISIONING",
					cluster_name: null,
					cluster_endpoint: null,
					cluster_status: "PENDING",
				}),
			],
			[
				{ environment_id: "e1", name: "db-prod", engine: "pg", endpoint: null, status: "ACTIVE" },
				{ environment_id: "e2", name: "db-staging", engine: "pg", endpoint: null, status: "CREATING" },
			],
			[{ environment_id: "e2", name: "cache-staging", engine: "redis", endpoint: null, status: "PENDING" }],
			[GCP_DEPLOY],
		];
		const clusters = await readClusters(ACTOR);
		expect(clusters.map((c) => [c.project_cluster.id, c.environment_stage, c.status])).toEqual([
			["c1", "prod", "ACTIVE"],
			["c2", "staging", "PROVISIONING"],
		]);
		expect(clusters.map((c) => c.project_databases.map((d) => d.name))).toEqual([["db-prod"], ["db-staging"]]);
		expect(clusters.map((c) => c.project_caches.map((d) => d.name))).toEqual([[], ["cache-staging"]]);
		expect(clusters[1].project_cluster.kubeconfig).toEqual({ command: null, alternative: null, note: null });
		// base + databases + caches + ONE kubeconfig read (the unnamed cluster needs none).
		expect(h.selects).toBe(4);
	});

	it("sends the browser only what the page shows: no provider outputs, no reader endpoint", async () => {
		h.results = [
			[baseRow({})],
			[{ environment_id: "e1", name: "db-prod", engine: "pg", endpoint: "db.internal", status: "ACTIVE" }],
			[],
			[GCP_DEPLOY],
		];
		const [cluster] = await readClusters(ACTOR);
		// The reads never ask for the provider outputs (a credential's secret reference, an ARN) or the
		// reader endpoint, so no later spread can carry them to the client.
		for (const cols of h.columns.slice(0, 2)) {
			expect(cols).not.toContain("cluster_outputs");
			expect(cols).not.toContain("provider_outputs");
			expect(cols).not.toContain("reader_endpoint");
		}
		expect(Object.keys(cluster.project_databases[0]).sort()).toEqual(["endpoint", "engine", "name", "status"]);
		expect(Object.keys(cluster.project_cluster)).not.toContain("cluster_arn");
		expect(JSON.stringify(cluster)).not.toMatch(/secret|arn:/i);
	});

	it("reads nothing more when there are no clusters under management", async () => {
		h.results = [[]];
		expect(await readClusters(ACTOR)).toEqual([]);
		expect(h.selects).toBe(1);
	});
});

describe("readClusterList", () => {
	it("asks cluster:access_readonly only of clusters with an endpoint, and answers per cluster", async () => {
		h.results = [
			[
				baseRow({}),
				baseRow({ cluster_id: "c2", cluster_environment_id: "e2" }),
				baseRow({ cluster_id: "c3", cluster_environment_id: "e3", cluster_endpoint: null }),
			],
			[],
			[],
			[GCP_DEPLOY],
			[GCP_DEPLOY],
			[GCP_DEPLOY],
		];
		h.decisions.set("access_readonly:cluster:c2", false);
		const list = await readClusterList(ACTOR);
		expect(list.map((c) => [c.project_cluster.id, c.can_download_kubeconfig])).toEqual([
			["c1", true],
			["c2", false],
			["c3", false],
		]);
		expect(h.can.filter((k) => k.startsWith("access_readonly"))).toEqual([
			"access_readonly:cluster:c1",
			"access_readonly:cluster:c2",
		]);
		// One batched check, not one per cluster.
		expect(h.bulk).toEqual([2]);
	});

	it("explains instead of offering a download the mint refuses (a DRAFT environment over a live cluster)", async () => {
		h.results = [[baseRow({ environment_status: "DRAFT" })], [], [], [GCP_DEPLOY]];
		const [c] = await readClusterList(ACTOR);
		expect(c.can_download_kubeconfig).toBe(false);
		expect(c.kubeconfig_download_note).toMatch(/undeployed plan/);
	});

	it("offers no kubeconfig for a cluster a drift scan since its deploy reports deleted (#6736)", async () => {
		h.results = [[baseRow({ environment_status: "PROVISIONING" })], [], [], [GCP_DEPLOY]];
		h.drift.set("e1", {
			scannedAt: "2026-11-09T00:00:00Z",
			details: [{ address: "azurerm_resource_group.main", type: "azurerm_resource_group", kind: "deleted" }],
		});
		const [c] = await readClusterList(ACTOR);
		expect(c.project_cluster.observation).toEqual({
			kind: "missing",
			source: "drift",
			observedAt: "2026-11-09T00:00:00Z",
			deleted: ["azurerm_resource_group.main"],
		});
		expect(c.project_cluster.kubeconfig.command).toBeNull();
		expect(c.project_cluster.kubeconfig.alternative).toBeNull();
		expect(c.project_cluster.kubeconfig.note).toMatch(/deleted outside Alethia/);
		expect([c.can_download_kubeconfig, c.kubeconfig_download_note]).toEqual([false, null]);
		expect(c.status_since).toBe("2026-11-01T00:00:00.000Z");
		// Scoped to the address's org and the environments this list holds.
		expect(h.evidenceAsked).toEqual([{ orgId: "o1", ids: ["e1"] }]);
	});

	it("carries the version the cloud reported, and not_read — never the designed version as running — without one (#10669)", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		const [unread] = await readClusterList(ACTOR);
		expect(unread.project_cluster.version).toMatchObject({ state: "not_read", designed: "1.30", lastReadAt: null });
		expect(unread.project_cluster.version).not.toHaveProperty("running");

		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		h.selects = 0;
		h.versions.set("e1", {
			latest: {
				state: "read",
				provider: "gcp",
				readAt: "2027-01-01T08:00:00Z",
				method: "gke-api",
				controlPlane: { version: "1.31.4-gke.100" },
				nodePools: [],
				nodePoolsRead: 2,
				drift: { status: "ahead", level: "minor" },
			},
			lastRead: null,
		});
		const [read] = await readClusterList(ACTOR);
		expect(read.project_cluster.version).toMatchObject({
			state: "read",
			running: "1.31.4-gke.100",
			designed: "1.30",
			drift: { status: "ahead", level: "minor" },
		});
	});

	it("states what the cluster is: node pool, nodes, disk, estimate, account, last deploy, latest drift scan", async () => {
		h.results = [
			[
				baseRow({
					account_identity_id: "ci-1",
					account_name: "Acme GCP",
					account_id: "acme-prod-123",
					instance_types: ["e2-standard-4"],
					node_desired_size: 3,
					node_min_size: 2,
					node_max_size: 6,
					node_disk_size_gb: 80,
					cluster_monthly_cost: 612,
				}),
			],
			[],
			[],
			[GCP_DEPLOY],
		];
		h.drift.set("e1", {
			scannedAt: "2026-11-09T00:00:00Z",
			details: [
				{ address: "google_compute_firewall.a", type: "google_compute_firewall", kind: "modified" },
				{ address: "google_compute_firewall.b", type: "google_compute_firewall", kind: "modified" },
			],
		});
		const [c] = await readClusterList(ACTOR);
		expect(c.facts).toEqual({
			instance_types: ["e2-standard-4"],
			node_size: null,
			nodes: { desired: 3, min: 2, max: 6 },
			node_disk_size_gb: 80,
			monthly_estimate: 612,
			last_deployed_at: "2026-11-01T00:00:00.000Z",
			account: { name: "Acme GCP", account_id: "acme-prod-123" },
			drift: { checked_at: "2026-11-09T00:00:00Z", drifted: 2 },
		});
	});

	it("a cluster with no cloud account recorded names none, and an unscanned one no drift", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		const [c] = await readClusterList(ACTOR);
		expect(c.facts.account).toBeNull();
		expect(c.facts.drift).toBeNull();
		expect(c.facts.instance_types).toEqual([]);
	});

	it("a drift scan OLDER than the last deploy does not mark the cluster missing — the deploy replaced it", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		h.drift.set("e1", {
			scannedAt: "2026-10-01T00:00:00Z",
			details: [{ address: "google_container_cluster.main", type: "google_container_cluster", kind: "deleted" }],
		});
		const [c] = await readClusterList(ACTOR);
		expect(c.project_cluster.observation.kind).toBe("reported");
		expect(c.project_cluster.kubeconfig.command).toBe("alethia cluster kubeconfig gke-euw3-prod-web");
	});

	it("says nothing about the mint to a viewer without the permission", async () => {
		h.results = [[baseRow({ environment_status: "DRAFT" })], [], [], [GCP_DEPLOY]];
		h.decisions.set("access_readonly:cluster:c1", false);
		const [c] = await readClusterList(ACTOR);
		expect([c.can_download_kubeconfig, c.kubeconfig_download_note]).toEqual([false, null]);
	});

	it("is fail-closed: a PDP error is no download, not a failed page", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		h.decisions.set("access_readonly:cluster:c1", "throw");
		const [c] = await readClusterList(ACTOR);
		expect(c.can_download_kubeconfig).toBe(false);
	});

	it("carries the chips with org:view, in one batched read keyed on the cluster rows", async () => {
		h.results = [[baseRow({}), baseRow({ cluster_id: "c2", cluster_environment_id: "e2" })], [], [], [GCP_DEPLOY], [GCP_DEPLOY]];
		const list = await readClusterList(ACTOR);
		expect(h.chipIds).toEqual([["c1", "c2"]]);
		expect(list.map((c) => c.classification.length)).toEqual([1, 0]);
	});

	it("renders the clusters chipless without org:view, and never reads the chips", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		h.decisions.set("view:org:", false);
		const [c] = await readClusterList(ACTOR);
		expect(c.classification).toEqual([]);
		expect(h.chipIds).toEqual([]);
	});
});

// #6819: what "Last run failed" links to, and the list's filtered page.
describe("readClusterList — the last run", () => {
	it("carries the newest run of each cluster's environment, and null where there is none", async () => {
		h.results = [
			[baseRow({}), baseRow({ cluster_id: "c2", cluster_environment_id: "e2" })],
			[],
			[],
			[GCP_DEPLOY],
			[GCP_DEPLOY],
			// The last-run read: one row per environment, `job_id` null where it has no run.
			[
				{ environment_id: "e1", job_id: "job-7" },
				{ environment_id: "e2", job_id: null },
			],
		];
		const list = await readClusterList(ACTOR);
		expect(list.map((c) => [c.project_cluster.id, c.last_job_id])).toEqual([
			["c1", "job-7"],
			["c2", null],
		]);
	});

	it("is read in the actor's org, for the environments the list already holds, and only for runs", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY], [{ environment_id: "e1", job_id: "job-7" }]];
		await readClusterList(ACTOR);
		const lastRunWhere = h.wheres.at(-1);
		if (!isSql(lastRunWhere)) throw new Error("the last-run read was built with no WHERE");
		const rendered = dialect.sqlToQuery(lastRunWhere);
		// The org first, then the environments the list holds, then the three kinds of run.
		expect(rendered.params).toEqual(["o1", "e1", "PLAN", "DEPLOY", "DESTROY"]);
		expect(rendered.sql.replace(/\s+/g, " ")).toMatch(/"jobs"\."org_id" = \$1 and "jobs"\."environment_id" in \(\$2\)/);
	});
});

describe("readClustersPage", () => {
	/** Two projects' clusters: p1 on GCP in europe-west3, p2 on AWS in eu-central-1. */
	function twoProjects() {
		h.results = [
			[
				baseRow({}),
				baseRow({
					id: "p2",
					project_name: "search",
					cluster_id: "c2",
					// Created after c1, so it leads the newest-first page.
					cluster_created_at: new Date("2026-10-02T00:00:00Z"),
					cluster_environment_id: "e2",
					provider: "aws",
					region: "eu-central-1",
					environment_status: "FAILED",
				}),
			],
			[],
			[],
			[GCP_DEPLOY],
			[GCP_DEPLOY],
		];
	}

	it("the pristine first page is the whole list, newest cluster first, with facets over all of it", async () => {
		twoProjects();
		const page = await readClustersPage(ACTOR);
		expect(page.rows.map((r) => r.cluster.project_cluster.id)).toEqual(["c2", "c1"]);
		expect(page.rows.map((r) => r.id)).toEqual(["c2", "c1"]);
		expect(page).toMatchObject({ nextCursor: null, universeEmpty: false });
		expect(page.facets?.clouds.map((o) => o.value)).toEqual(["aws", "gcp"]);
	});

	it("a filter narrows the rows and leaves the facets alone", async () => {
		twoProjects();
		const page = await readClustersPage(ACTOR, { statuses: ["failed"] });
		expect(page.rows.map((r) => r.id)).toEqual(["c2"]);
		expect(page.universeEmpty).toBe(false);
		expect(page.facets?.clouds.map((o) => o.value)).toEqual(["aws", "gcp"]);
	});

	it("a project is a SCOPE: its page lists and offers only its own clusters", async () => {
		twoProjects();
		const page = await readClustersPage(ACTOR, { projectId: "p2" });
		expect(page.rows.map((r) => r.id)).toEqual(["c2"]);
		expect(page.facets?.clouds.map((o) => o.value)).toEqual(["aws"]);
		expect(page.facets?.regions.map((o) => o.value)).toEqual(["eu-central-1"]);
	});

	it("pages on the server: a page of one carries the cursor to the next", async () => {
		twoProjects();
		const page = await readClustersPage(ACTOR, { limit: 1 });
		expect(page.rows.map((r) => r.id)).toEqual(["c2"]);
		expect(page.nextCursor).not.toBeNull();
	});

	it("still enforces project:view first — a refused page reads nothing", async () => {
		h.decisions.set("view:project:", false);
		await expect(readClustersPage(ACTOR)).rejects.toBeInstanceOf(ForbiddenError);
		expect(h.selects).toBe(0);
	});
});

describe("clusters.detail — one cluster by id, for a `?selected=` link (LST-3 #7485)", () => {
	const client = createRouterClient(clustersRouter, { context: { actor: ACTOR } });
	const C2 = "22222222-2222-4222-8222-222222222222";
	const P2 = "44444444-4444-4444-8444-444444444444";

	/** The database's answer to a by-id read: the one cluster C2 of P2. */
	function seedOne() {
		h.results = [
			[baseRow({ id: P2, project_name: "search", cluster_id: C2, cluster_environment_id: "e2" })],
			[],
			[],
			[GCP_DEPLOY],
		];
	}

	it("answers the cluster, composed as the page composes it", async () => {
		seedOne();
		h.viewable = ["p1", P2];
		const out = await client.detail({ clusterId: C2 });
		expect(out?.project_cluster.id).toBe(C2);
		expect(out?.project_name).toBe("search");
		// The page's own per-card facts ride along: the same shape as a row of `clusters.page`.
		expect(out).toHaveProperty("can_download_kubeconfig");
		expect(out).toHaveProperty("classification");
		expect(out).toHaveProperty("last_job_id");
	});

	it("narrows IN THE QUERY: the base read names the cluster id, after the org and visibility predicates", async () => {
		seedOne();
		h.viewable = ["p1", P2];
		await client.detail({ clusterId: C2 });
		const where = baseWhere();
		expect(where.params).toContain("o1");
		expect(where.params).toContain(C2);
		expect(where.sql).toMatch(/"project_cluster"\."org_id" = \$1/);
		expect(where.sql).toMatch(/"project_cluster"\."id" = \$\d+/);
		// Only that one cluster's environment is read for its data services and evidence.
		expect(h.evidenceAsked).toEqual([{ orgId: "o1", ids: ["e2"] }]);
	});

	it("a project scope is part of the query too", async () => {
		seedOne();
		h.viewable = ["p1", P2];
		await client.detail({ clusterId: C2, projectId: P2 });
		const where = baseWhere();
		expect(where.params).toContain(C2);
		expect(where.params).toContain(P2);
		expect(where.sql).toMatch(/"project_cluster"\."project_id" = \$\d+/);
	});

	it("a cluster the read does not hold — unseen, of another project, or gone — answers null", async () => {
		h.results = [[]];
		expect(await client.detail({ clusterId: "66666666-6666-4666-8666-666666666666" })).toBeNull();
		h.results = [[]];
		h.selects = 0;
		h.wheres = [];
		expect(await client.detail({ clusterId: C2, projectId: "55555555-5555-4555-8555-555555555555" })).toBeNull();
	});

	it("the list read stays unnarrowed: no cluster-id predicate without a selection", async () => {
		h.results = [[baseRow({})], [], [], [GCP_DEPLOY]];
		await readClusterList(ACTOR);
		expect(baseWhere().params).not.toContain(C2);
		expect(baseWhere().sql).not.toMatch(/"project_cluster"\."id" = /);
	});

	it("enforces project:view first, and refuses a malformed id before reading", async () => {
		h.decisions.set("view:project:", false);
		await expect(client.detail({ clusterId: C2 })).rejects.toBeTruthy();
		expect(h.selects).toBe(0);
		h.decisions.clear();
		await expect(client.detail({ clusterId: "nope" })).rejects.toBeTruthy();
		expect(h.selects).toBe(0);
	});
});

describe("the cloud account is told only to a caller who may view it", () => {
	const C2 = "22222222-2222-4222-8222-222222222222";
	const client = createRouterClient(clustersRouter, { context: { actor: ACTOR } });

	/** One cluster C2 running in cloud account ci-1 ("Acme GCP", acme-prod-123). */
	function seedWithAccount() {
		h.results = [
			[baseRow({ cluster_id: C2, account_identity_id: "ci-1", account_name: "Acme GCP", account_id: "acme-prod-123" })],
			[],
			[],
			[GCP_DEPLOY],
		];
		h.selects = 0;
	}

	/** The account each surface answers, in turn: the agent's and the picker's read, the list, the page, the record. */
	async function everySurface() {
		const out: unknown[] = [];
		seedWithAccount();
		out.push((await readClusters(ACTOR))[0]?.facts.account);
		seedWithAccount();
		out.push((await readClusterList(ACTOR))[0]?.facts.account);
		seedWithAccount();
		out.push((await readClustersPage(ACTOR)).rows[0]?.cluster.facts.account);
		seedWithAccount();
		out.push((await client.detail({ clusterId: C2 }))?.facts.account);
		return out;
	}

	it("names the account and its id to a caller with view on that cloud identity, on every surface", async () => {
		expect(await everySurface()).toEqual(Array(4).fill({ name: "Acme GCP", account_id: "acme-prod-123" }));
		expect(h.can).toContain("view:cloud_identity:ci-1");
	});

	it("leaves the account out for a project viewer without view on the cloud identity, on every surface", async () => {
		h.decisions.set("view:cloud_identity:ci-1", false);
		const accounts = await everySurface();
		expect(accounts).toEqual([null, null, null, null]);
		// The provider and region still say where it runs.
		seedWithAccount();
		const [c] = await readClusters(ACTOR);
		expect(c?.cloud_identities?.provider).toBe("gcp");
		expect(c?.region).toBe("europe-west3");
	});

	it("leaves the account out when the check fails, rather than showing it", async () => {
		h.decisions.set("view:cloud_identity:ci-1", "throw");
		expect(await everySurface()).toEqual([null, null, null, null]);
	});
});
