// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// MCP read tools (lib/ai/tools/read.ts). Each tool wraps a PDP-gated server action;
// the tests mock every action boundary and assert the trimmed/secret-free output
// shapes + present/absent-row branching of each tool's execute handler.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/app/server/actions/aws/identities", () => ({
	getVerifiedCloudIdentities: vi.fn(),
}));
vi.mock("@/app/server/actions/cloud-resources", () => ({
	getCloudIdentityInventory: vi.fn(),
}));
vi.mock("@/app/server/actions/clusters", () => ({ getClusters: vi.fn() }));
vi.mock("@/lib/rpc/procedures/connectors", () => ({
	readConnectorsWithStatus: vi.fn(),
}));
vi.mock("@/app/server/actions/jobs", () => ({
	getJobs: vi.fn(),
}));
// The single-job reads are the jobs read procedures' readers (#6121), which apply job visibility.
vi.mock("@/lib/rpc/procedures/jobs", () => ({
	readJob: vi.fn(),
	readPlanResult: vi.fn(),
}));
vi.mock("@/app/server/actions/runners", () => ({
	getRunnersWithReleases: vi.fn(),
}));
vi.mock("@/app/server/actions/projects", () => ({
	getProject: vi.fn(),
	getProjects: vi.fn(),
}));
vi.mock("@/app/server/actions/drift", () => ({
	getLatestDriftPosture: vi.fn(),
}));
vi.mock("@/app/server/actions/billing", () => ({
	getOrgUsage: vi.fn(),
	getAiUsageSummary: vi.fn(),
	getBillingSummary: vi.fn(),
}));

import { readTools } from "@/lib/ai/tools/read";
import { getVerifiedCloudIdentities } from "@/app/server/actions/aws/identities";
import { getCloudIdentityInventory } from "@/app/server/actions/cloud-resources";
import { getClusters } from "@/app/server/actions/clusters";
import { readConnectorsWithStatus } from "@/lib/rpc/procedures/connectors";
import { getJobs } from "@/app/server/actions/jobs";
import { readJob as getJob, readPlanResult as getPlanResult } from "@/lib/rpc/procedures/jobs";
import { getRunnersWithReleases } from "@/app/server/actions/runners";
import { getProject, getProjects } from "@/app/server/actions/projects";
import {
	getAiUsageSummary,
	getBillingSummary,
	getOrgUsage,
} from "@/app/server/actions/billing";

// Helper: invoke a tool's execute handler regardless of the ai-SDK options arg.
const run = (t: { execute?: unknown }, args: unknown) =>
	(t.execute as (a: unknown, o: unknown) => Promise<unknown>)(args, {} as never);

beforeEach(() => {
	vi.clearAllMocks();
});

describe("get_project", () => {
	it("trims project + maps full components when cluster/network present", async () => {
		vi.mocked(getProject).mockResolvedValue({
			project: {
				id: "p1",
				project_name: "alpha",
				status: "ready",
				region: "eu-west-1",
				environment_stage: "prod",
				default_environment_id: "e1",
			},
			environments: [
				{ id: "e1", name: "production", stage: "production", status: "ACTIVE", is_default: true, project_id: "p1" },
				{ id: "e2", name: "staging", stage: "staging", status: "DRAFT", is_default: false, project_id: "p1" },
			],
			cloudProvider: "aws",
			components: {
				cluster: {
					cluster_version: "1.30",
					instance_types: ["m5.large"],
					node_min_size: 1,
					node_desired_size: 2,
					node_max_size: 5,
				},
				network: {
					provision_network: true,
					cidr_block: "10.0.0.0/16",
					single_nat_gateway: false,
				},
				dns: { enabled: true },
				databases: [{ name: "db1", engine: "postgres", secret: "nope" }],
				caches: [{ name: "c1", engine: "redis" }],
				queues: [{ name: "q1" }, { name: "q2" }],
				topics: [{ name: "t1" }],
				nosql_tables: [{ name: "n1" }],
				secrets: [{ name: "s1" }],
			},
		} as never);

		const out = (await run(readTools().get_project, {
			projectId: "p1",
		})) as Record<string, unknown>;

		expect(getProject).toHaveBeenCalledWith("p1");
		expect(out).toMatchObject({
			id: "p1",
			name: "alpha",
			status: "ready",
			region: "eu-west-1",
			provider: "aws",
			environment: "prod",
			// #9246: the id `plan` takes, and every environment without their other columns.
			environment_id: "e1",
			environments: [
				{ id: "e1", name: "production", stage: "production", status: "ACTIVE", is_default: true },
				{ id: "e2", name: "staging", stage: "staging", status: "DRAFT", is_default: false },
			],
		});
		const comp = out.components as Record<string, unknown>;
		expect(comp.cluster).toEqual({
			version: "1.30",
			instance_types: ["m5.large"],
			node_min: 1,
			node_desired: 2,
			node_max: 5,
		});
		expect(comp.network).toEqual({
			provision: true,
			cidr: "10.0.0.0/16",
			single_nat: false,
		});
		expect(comp.dns_enabled).toBe(true);
		// secret-free: only name+engine survive the trim.
		expect(comp.databases).toEqual([{ name: "db1", engine: "postgres" }]);
		expect(comp.caches).toEqual([{ name: "c1", engine: "redis" }]);
		expect(comp.queues).toEqual(["q1", "q2"]);
		expect(comp.topics).toEqual(["t1"]);
		expect(comp.nosql).toEqual(["n1"]);
		expect(comp.secrets).toEqual(["s1"]);
	});

	it("nulls cluster/network and defaults dns/arrays when components absent", async () => {
		vi.mocked(getProject).mockResolvedValue({
			project: {
				id: "p2",
				project_name: "beta",
				status: "draft",
				region: "us-east-1",
				environment_stage: "dev",
				default_environment_id: null,
			},
			environments: [],
			cloudProvider: "gcp",
			components: {
				cluster: null,
				network: null,
			},
		} as never);

		const out = (await run(readTools().get_project, {
			projectId: "p2",
		})) as Record<string, unknown>;
		expect(out.environment_id).toBeNull();
		expect(out.environments).toEqual([]);
		const comp = out.components as Record<string, unknown>;
		expect(comp.cluster).toBeNull();
		expect(comp.network).toBeNull();
		expect(comp.dns_enabled).toBe(false);
		expect(comp.databases).toEqual([]);
		expect(comp.caches).toEqual([]);
		expect(comp.queues).toEqual([]);
		expect(comp.secrets).toEqual([]);
	});
});

describe("list_projects", () => {
	it("maps each project to the flat trimmed shape", async () => {
		vi.mocked(getProjects).mockResolvedValue([
			{
				id: "p1",
				project_name: "alpha",
				slug: "alpha",
				status: "ready",
				cloud_provider: "aws",
				region: "eu-west-1",
				environment_stage: "prod",
				extra: "dropped",
			},
		] as never);

		const out = (await run(readTools().list_projects, {})) as {
			projects: Array<Record<string, unknown>>;
		};
		expect(out.projects).toEqual([
			{
				id: "p1",
				name: "alpha",
				slug: "alpha",
				status: "ready",
				provider: "aws",
				region: "eu-west-1",
				environment: "prod",
			},
		]);
	});
});

describe("list_jobs", () => {
	const mkJobs = (n: number, environment_id?: string) =>
		Array.from({ length: n }, (_, i) => ({
			id: `j${i}`,
			job_type: "plan",
			status: "done",
			project_name: "alpha",
			cloud_provider: "aws",
			environment_id,
			created_at: "t",
			completed_at: "t2",
		}));

	it("defaults to 20 results when no limit given", async () => {
		vi.mocked(getJobs).mockResolvedValue(mkJobs(30) as never);
		const out = (await run(readTools().list_jobs, {})) as { jobs: unknown[] };
		expect(out.jobs).toHaveLength(20);
	});

	it("honors the limit and trims the job shape", async () => {
		vi.mocked(getJobs).mockResolvedValue(mkJobs(30) as never);
		const out = (await run(readTools().list_jobs, { limit: 3 })) as {
			jobs: Array<Record<string, unknown>>;
		};
		expect(out.jobs).toHaveLength(3);
		expect(out.jobs[0]).toEqual({
			id: "j0",
			type: "plan",
			status: "done",
			project: "alpha",
			provider: "aws",
			created_at: "t",
			completed_at: "t2",
		});
	});

	it("defaults the filter to the scoped environment, so 'what ran here' is about the env on screen", async () => {
		vi.mocked(getJobs).mockResolvedValue([
			...mkJobs(2, "env-a"),
			...mkJobs(3, "env-b"),
			...mkJobs(1),
		] as never);
		const out = (await run(readTools({ environmentId: "env-b" }).list_jobs, {})) as {
			jobs: Array<Record<string, unknown>>;
		};
		expect(out.jobs).toHaveLength(3);
		expect(out.jobs.every((j) => j.environment_id === "env-b")).toBe(true);
	});

	it("lets an explicit environmentId override the scoped default", async () => {
		vi.mocked(getJobs).mockResolvedValue([...mkJobs(2, "env-a"), ...mkJobs(3, "env-b")] as never);
		const out = (await run(readTools({ environmentId: "env-b" }).list_jobs, {
			environmentId: "env-a",
		})) as { jobs: unknown[] };
		expect(out.jobs).toHaveLength(2);
	});

	it("reads every job when nothing is scoped (the org agent, as before)", async () => {
		vi.mocked(getJobs).mockResolvedValue([...mkJobs(2, "env-a"), ...mkJobs(3, "env-b")] as never);
		const out = (await run(readTools().list_jobs, {})) as { jobs: unknown[] };
		expect(out.jobs).toHaveLength(5);
		expect(readTools().list_jobs.description).not.toContain("scoped");
		expect(readTools({ environmentId: "env-b" }).list_jobs.description).toContain("env-b");
	});
});

describe("get_job", () => {
	it("returns an error object when the job is missing", async () => {
		vi.mocked(getJob).mockResolvedValue(null as never);
		const out = await run(readTools().get_job, { jobId: "x" });
		expect(out).toEqual({ error: "Job not found." });
	});

	it("returns the trimmed job (incl. error_message) when present", async () => {
		vi.mocked(getJob).mockResolvedValue({
			id: "j1",
			job_type: "deploy",
			status: "failed",
			error_message: "boom",
			project_id: "p1",
			environment_id: "e1",
			created_at: "t",
			completed_at: null,
		} as never);
		const out = await run(readTools().get_job, { jobId: "j1" });
		expect(out).toEqual({
			id: "j1",
			type: "deploy",
			status: "failed",
			error: "boom",
			project_id: "p1",
			environment_id: "e1",
			created_at: "t",
			completed_at: null,
		});
	});
});

describe("get_plan_result", () => {
	it("returns status, error, and output_keys from execution_metadata", async () => {
		vi.mocked(getPlanResult).mockResolvedValue({
			status: "completed",
			error_message: null,
			execution_metadata: { kubeconfig: "x", endpoint: "y" },
		} as never);
		const out = await run(readTools().get_plan_result, { jobId: "j1" });
		expect(out).toEqual({
			status: "completed",
			error: null,
			output_keys: ["kubeconfig", "endpoint"],
			verify_verdict: null,
			verify_result: null,
		});
	});

	it("surfaces the elench verify verdict + report when present", async () => {
		const report = { verdict: "fail", catalog_version: "v", provider: "aws", controls: [], summary: { pass: 0, fail: 1, warn: 0, not_evaluable: 0 } };
		vi.mocked(getPlanResult).mockResolvedValue({
			status: "completed",
			error_message: null,
			execution_metadata: { verify_result: report },
		} as never);
		const out = (await run(readTools().get_plan_result, { jobId: "j3" })) as {
			verify_verdict: string | null;
			verify_result: unknown;
		};
		expect(out.verify_verdict).toBe("fail");
		expect(out.verify_result).toEqual(report);
	});

	it("yields empty output_keys when execution_metadata is null", async () => {
		vi.mocked(getPlanResult).mockResolvedValue({
			status: "queued",
			error_message: null,
			execution_metadata: null,
		} as never);
		const out = (await run(readTools().get_plan_result, { jobId: "j2" })) as {
			output_keys: string[];
		};
		expect(out.output_keys).toEqual([]);
	});
});

describe("list_runners", () => {
	it("derives the online boolean from ONLINE status", async () => {
		vi.mocked(getRunnersWithReleases).mockResolvedValue([
			{ id: "r1", name: "a", operator: "managed", status: "ONLINE", version: "1" },
			{ id: "r2", name: "b", operator: "self", status: "OFFLINE", version: "2" },
		] as never);
		const out = (await run(readTools().list_runners, {})) as {
			runners: Array<Record<string, unknown>>;
		};
		expect(out.runners[0].online).toBe(true);
		expect(out.runners[1].online).toBe(false);
		expect(out.runners[0]).toEqual({
			id: "r1",
			name: "a",
			operator: "managed",
			status: "ONLINE",
			version: "1",
			online: true,
		});
	});
});

describe("list_clusters", () => {
	it("maps cluster details + provider when nested rows present", async () => {
		vi.mocked(getClusters).mockResolvedValue([
			{
				id: "c1",
				project_name: "alpha",
				region: "eu-west-1",
				environment_stage: "prod",
				status: "live",
				cloud_identities: { provider: "aws" },
				project_cluster: {
					id: "pc1",
					cluster_name: "k8s",
					cluster_endpoint: "https://x",
					cluster_version: "1.30",
					argocd_url: "https://argo",
					status: "ready",
					version: {
						state: "read",
						running: "1.31",
						platformVersion: "eks.9",
						designed: "1.30",
						readAt: "2027-01-01T08:00:00Z",
						drift: { status: "ahead", level: "minor" },
						nodePools: [{ name: "workers", version: "1.30" }],
						nodePoolsRead: 2,
						nodePoolsUnread: null,
						support: {
							plan: "standard",
							end: "2027-11-26",
							standardEnd: "2027-11-26",
							extendedEnd: null,
							daysLeft: 329,
							warning: "none",
							source: "provider_api",
							sourceUrl: "https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeClusterVersions.html",
							asOf: null,
						},
						supportUnknown: null,
					},
				},
				project_databases: [{ name: "db", engine: "postgres", endpoint: "e" }],
				project_caches: [{ name: "ca", engine: "redis" }],
				project_dns: { domain_name: "ex.com", enabled: true },
			},
		] as never);
		const out = (await run(readTools().list_clusters, {})) as {
			clusters: Array<Record<string, unknown>>;
		};
		const c = out.clusters[0];
		// #6122: one entry per cluster — keyed on the cluster row, with its project beside it.
		expect([c.id, c.project_id]).toEqual(["pc1", "c1"]);
		expect(c.provider).toBe("aws");
		expect(c.cluster).toEqual({
			name: "k8s",
			endpoint: "https://x",
			version: "1.30",
			argocd_url: "https://argo",
			status: "ready",
		});
		expect(c.databases).toEqual([
			{ name: "db", engine: "postgres", endpoint: "e" },
		]);
		expect(c.dns).toEqual({ domain: "ex.com", enabled: true });
		// #10669: the version the cloud reported, beside the design's — never the design's as running.
		expect(c).toMatchObject({
			version_state: "read",
			version_running: "1.31",
			version_designed: "1.30",
			version_drift: "ahead",
			node_pools_differing: [{ name: "workers", version: "1.30" }],
			support_end: "2027-11-26",
			support_source: "provider_api",
		});
	});

	it("nulls provider/cluster/dns and empties arrays when nested rows absent", async () => {
		vi.mocked(getClusters).mockResolvedValue([
			{
				id: "c2",
				project_name: "beta",
				region: "us-east-1",
				environment_stage: "dev",
				status: "pending",
			},
		] as never);
		const out = (await run(readTools().list_clusters, {})) as {
			clusters: Array<Record<string, unknown>>;
		};
		const c = out.clusters[0];
		expect(c.provider).toBeNull();
		expect(c.cluster).toBeNull();
		expect(c.dns).toBeNull();
		expect(c.databases).toEqual([]);
		expect(c.caches).toEqual([]);
		// No cluster row: nothing was read, and nothing is claimed.
		expect(c).toMatchObject({ version_state: "not_read", version_running: null, version_designed: null });
	});
});

describe("list_connectors", () => {
	it("maps connectors to the trimmed status shape", async () => {
		vi.mocked(readConnectorsWithStatus).mockResolvedValue([
			{
				slug: "datadog",
				name: "Datadog",
				category: "observability",
				status: "connected",
				connected: true,
				token_health: "ok",
				secret: "dropped",
			},
		] as never);
		const out = (await run(readTools().list_connectors, {})) as {
			connectors: Array<Record<string, unknown>>;
		};
		expect(out.connectors).toEqual([
			{
				slug: "datadog",
				name: "Datadog",
				category: "observability",
				status: "connected",
				connected: true,
				token_health: "ok",
				health: "connected",
				accounts: [],
			},
		]);
	});

	it("lists a cloud connector's accounts with when each was last checked and last passed", async () => {
		vi.mocked(readConnectorsWithStatus).mockResolvedValue([
			{
				slug: "aws",
				name: "AWS",
				category: "cloud",
				status: "connected",
				connected: true,
				accounts: [
					{
						identityId: "ci-1",
						name: "staging",
						status: "degraded",
						testedAt: "2026-12-29T08:56:00.000Z",
						passedAt: "2026-12-26T09:00:00.000Z",
						lastError: "AccessDenied",
					},
					{ identityId: "ci-2", name: "sandbox", status: "failed", testedAt: "2026-12-29T08:56:00.000Z" },
				],
			},
		] as never);
		const out = (await run(readTools().list_connectors, {})) as {
			connectors: Array<Record<string, unknown>>;
		};
		expect(out.connectors[0].accounts).toEqual([
			{ id: "ci-1", name: "staging", status: "degraded", checked_at: "2026-12-29T08:56:00.000Z", last_passed_at: "2026-12-26T09:00:00.000Z" },
			{ id: "ci-2", name: "sandbox", status: "failed", checked_at: "2026-12-29T08:56:00.000Z", last_passed_at: null },
		]);
	});
});

describe("list_cloud_identities", () => {
	it("wraps the verified identities under an identities key", async () => {
		const identities = [{ id: "ci1", name: "prod", displayId: "1234", provider: "aws" }];
		vi.mocked(getVerifiedCloudIdentities).mockResolvedValue(identities as never);
		const out = await run(readTools().list_cloud_identities, {});
		expect(out).toEqual({ identities });
	});
});

describe("get_cached_resources", () => {
	it("passes the id through and returns the live inventory verbatim", async () => {
		const inventory = {
			networks: [{ native_id: "vpc-1" }],
			subnets: [],
			regions: ["eu-west-1"],
		};
		vi.mocked(getCloudIdentityInventory).mockResolvedValue(inventory as never);
		const out = await run(readTools().get_cached_resources, {
			cloudIdentityId: "ci1",
		});
		expect(getCloudIdentityInventory).toHaveBeenCalledWith("ci1");
		expect(out).toBe(inventory);
	});
});

describe("get_org_usage", () => {
	it("maps the usage report to the trimmed snake_case metrics shape", async () => {
		vi.mocked(getOrgUsage).mockResolvedValue({
			plan: "pro",
			usedMinutes: 120,
			includedMinutes: 500,
			overageMinutes: 0,
			overageCost: { minor: 0, currency: "usd" },
			pct: 0.24,
			runningJobs: 2,
			maxConcurrentJobs: 5,
			periodStart: "2026-07-01",
			periodEnd: "2026-07-31",
			approaching: false,
			hardCap: false,
		} as never);
		const out = (await run(readTools().get_org_usage, {})) as Record<string, unknown>;
		expect(out).toEqual({
			plan: "pro",
			used_minutes: 120,
			included_minutes: 500,
			overage_minutes: 0,
			overage_cost_minor: 0,
			overage_currency: "usd",
			overage_cost_usd: 0,
			pct: 0.24,
			running_jobs: 2,
			max_concurrent_jobs: 5,
			period_start: "2026-07-01",
			period_end: "2026-07-31",
		});
	});

	it("guards a non-finite pct (Infinity → null) so the dashboard never renders NaN", async () => {
		vi.mocked(getOrgUsage).mockResolvedValue({
			plan: "community",
			usedMinutes: 30,
			includedMinutes: 0,
			overageMinutes: 30,
			overageCost: { minor: 150, currency: "usd" },
			pct: Number.POSITIVE_INFINITY,
			runningJobs: 0,
			maxConcurrentJobs: null,
			periodStart: "2026-07-01",
			periodEnd: "2026-07-31",
			approaching: true,
			hardCap: false,
		} as never);
		const out = (await run(readTools().get_org_usage, {})) as { pct: number | null };
		expect(out.pct).toBeNull();
	});

	it("states a EUR estimate as minor units + currency, and never as dollars", async () => {
		vi.mocked(getOrgUsage).mockResolvedValue({
			plan: "pro",
			usedMinutes: 800,
			includedMinutes: 500,
			overageMinutes: 300,
			overageCost: { minor: 330, currency: "eur" },
			pct: 1.6,
			runningJobs: 0,
			maxConcurrentJobs: 5,
			periodStart: "2026-07-01",
			periodEnd: "2026-07-31",
			approaching: true,
			hardCap: false,
		} as never);
		const out = (await run(readTools().get_org_usage, {})) as Record<string, unknown>;
		expect(out).toMatchObject({ overage_cost_minor: 330, overage_currency: "eur", overage_cost_usd: null });
	});
});

describe("get_ai_usage", () => {
	it("maps the AI standing to the trimmed shape (tier + session/weekly, no secret fields)", async () => {
		vi.mocked(getAiUsageSummary).mockResolvedValue({
			enabled: true,
			tier: "ai_plus",
			sessionUsed: 12,
			sessionBudget: 200,
			sessionResetAt: "2100-01-01T00:00:00.000Z",
			weeklyUsed: 42,
			weeklyBudget: 1500,
			weeklyResetAt: "2100-01-02T00:00:00.000Z",
			purchasedBalance: 250,
		} as never);
		const out = (await run(readTools().get_ai_usage, {})) as Record<string, unknown>;
		expect(out).toEqual({
			enabled: true,
			tier: "ai_plus",
			session_used: 12,
			session_budget: 200,
			session_reset_at: "2100-01-01T00:00:00.000Z",
			weekly_used: 42,
			weekly_budget: 1500,
			weekly_reset_at: "2100-01-02T00:00:00.000Z",
			purchased_balance: 250,
		});
	});

	it("passes a null session reset through (no active session)", async () => {
		vi.mocked(getAiUsageSummary).mockResolvedValue({
			enabled: true,
			tier: "ai_free",
			sessionUsed: 0,
			sessionBudget: 130,
			sessionResetAt: null,
			weeklyUsed: 0,
			weeklyBudget: 510,
			weeklyResetAt: "2100-01-02T00:00:00.000Z",
			purchasedBalance: 0,
		} as never);
		const out = (await run(readTools().get_ai_usage, {})) as Record<string, unknown>;
		expect(out.session_reset_at).toBeNull();
	});
});

describe("get_billing_summary", () => {
	it("maps the secret-free billing state (drops stripe ids / card data)", async () => {
		// Extra secret-bearing fields on the source must NOT survive the trim.
		vi.mocked(getBillingSummary).mockResolvedValue({
			hosted: true,
			hasOrg: true,
			plan: "pro",
			status: "active",
			state: "active",
			seats: 5,
			memberCount: 3,
			unitAmount: { minor: 2000, currency: "usd" },
			cancelAtPeriodEnd: false,
			currentPeriodEnd: "2026-08-01",
			canManage: true,
			stripeCustomerId: "cus_secret",
			defaultCard: "4242",
		} as never);
		const out = (await run(readTools().get_billing_summary, {})) as Record<string, unknown>;
		expect(out).toEqual({
			hosted: true,
			has_org: true,
			plan: "pro",
			status: "active",
			state: "active",
			seats: 5,
			member_count: 3,
			unit_amount: 2000,
			currency: "usd",
			unit_amount_usd: 20,
			cancel_at_period_end: false,
			current_period_end: "2026-08-01",
		});
		// Confirm no secret-bearing fields leaked through.
		expect(out).not.toHaveProperty("stripeCustomerId");
		expect(out).not.toHaveProperty("defaultCard");
		expect(out).not.toHaveProperty("canManage");
	});

	// THE DEFECT #4176 WAS OPENED FOR, at the one surface where the field name is a published
	// contract rather than an internal one. A EUR subscription used to put euros in a field called
	// `unit_amount_usd`, and the model had nothing else to read. Now the amount is in the
	// `unit_amount` + `currency` pair, and the deprecated field goes NULL rather than lying —
	// which is the assertion that fails if someone "simplifies" it back to a straight passthrough.
	it("gives a EUR subscription the currency-carrying pair and nulls the deprecated USD field", async () => {
		vi.mocked(getBillingSummary).mockResolvedValue({
			hosted: true,
			hasOrg: true,
			plan: "pro",
			status: "active",
			state: "active",
			seats: 5,
			memberCount: 3,
			unitAmount: { minor: 1800, currency: "eur" },
			cancelAtPeriodEnd: false,
			currentPeriodEnd: "2026-08-01",
			canManage: true,
		} as never);
		const out = (await run(readTools().get_billing_summary, {})) as Record<string, unknown>;
		expect(out.unit_amount).toBe(1800);
		expect(out.currency).toBe("eur");
		expect(out.unit_amount_usd).toBeNull();
	});

	// A CUSTOM/UNKNOWN price is null in all three, so a consumer cannot tell "no price" apart
	// from "zero" by accident — `unit_amount: 0` is a real free plan and must stay distinct.
	it("reports a custom price as null in every amount field", async () => {
		vi.mocked(getBillingSummary).mockResolvedValue({
			hosted: true,
			hasOrg: true,
			plan: "enterprise",
			status: "active",
			state: "active",
			seats: null,
			memberCount: 3,
			unitAmount: null,
			cancelAtPeriodEnd: false,
			currentPeriodEnd: null,
			canManage: true,
		} as never);
		const out = (await run(readTools().get_billing_summary, {})) as Record<string, unknown>;
		expect(out.unit_amount).toBeNull();
		expect(out.currency).toBeNull();
		expect(out.unit_amount_usd).toBeNull();
	});
});
