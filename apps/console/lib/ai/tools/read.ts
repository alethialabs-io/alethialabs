// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { tool } from "ai";
import { z } from "zod";
import { getVerifiedCloudIdentities } from "@/app/server/actions/aws/identities";
import {
	getAiUsageSummary,
	getBillingSummary,
	getOrgUsage,
} from "@/app/server/actions/billing";
import { getCloudIdentityInventory } from "@/app/server/actions/cloud-resources";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { getClusters } from "@/app/server/actions/clusters";
import { clusterVersionFields, clusterVersionView } from "@/lib/clusters/version-readback";
import { readConnectorsWithStatus } from "@/lib/rpc/procedures/connectors";
import { getLatestDriftPosture } from "@/app/server/actions/drift";
import { getJobs } from "@/app/server/actions/jobs";
import { readJob, readPlanResult } from "@/lib/rpc/procedures/jobs";
import { getRunnersWithReleases } from "@/app/server/actions/runners";
import { getProject, getProjects } from "@/app/server/actions/projects";

const names = (a: Array<{ name: string }> | undefined) =>
	(a ?? []).map((x) => x.name);

/**
 * The `projectId` parameter's description. The real model (Haiku, AI soak 2026-11-26) passed a
 * project's NAME as its id — `get_project({ projectId: "soak-shop-…" })` — got the generic tool
 * error back, and concluded the project did not exist. The id is a UUID that only `list_projects`
 * returns, and saying so where the model reads the parameter is what steers it there first.
 */
const PROJECT_ID_HINT = "The project's id — a UUID from `list_projects`, never the project's name or slug.";

/**
 * One connector's health, in the state words `alethia connector list` uses: `undefined` for one with
 * nothing connected and nothing failing. A cloud connector's rollup (degraded / failed / testing)
 * outranks a clean connect; a git link's expired or failed refresh, or an API key the provider did
 * not accept, is named; anything else connected is `connected`. A state, never a credential.
 */
function connectorHealth(c: ConnectorWithConnection): string | undefined {
	if (c.cloud_health) return c.cloud_health;
	if (!c.connected) return undefined;
	if (c.token_health === "expired") return "expired";
	if (c.token_health === "refresh_failed") return c.category === "git" ? "failed" : "unverified";
	return "connected";
}

/**
 * Read tools — each wraps an existing PDP-gated server action (the actor was
 * already authorized by the route; the actions re-check their own verb). Returns
 * are TRIMMED and SECRET-FREE (never argocd passwords, tokens, or credentials).
 *
 * `opts.environmentId` is the environment a project conversation is scoped to; `list_jobs`
 * defaults its filter to it so "what ran here" answers about the environment on screen.
 * The org agent passes nothing and reads every job, as before.
 */
export function readTools(opts?: { environmentId?: string | null }) {
	const scopedEnvironmentId = opts?.environmentId ?? null;
	return {
		get_project: tool({
			description:
				"Get one project's full configuration (components + sizes) by id. When the user names a project, call `list_projects` first and pass that project's `id` — a name is not an id. PDP-gated read.",
			inputSchema: z.object({ projectId: z.string().describe(PROJECT_ID_HINT) }),
			execute: async ({ projectId }) => {
				const { project, environments, cloudProvider, components } = await getProject(projectId);
				const c = components.cluster;
				const n = components.network;
				return {
					id: project.id,
					name: project.project_name,
					status: project.status,
					region: project.region,
					provider: cloudProvider,
					environment: project.environment_stage,
					// The default environment's id, and every environment's: `plan`, `request_apply` and
					// `request_destroy` take an environment id, and this is the read that answers it for a
					// project that has no jobs yet (#9246).
					environment_id: project.default_environment_id,
					environments: environments.map((e) => ({
						id: e.id,
						name: e.name,
						stage: e.stage,
						status: e.status,
						is_default: e.is_default,
					})),
					components: {
						cluster: c
							? {
									version: c.cluster_version,
									instance_types: c.instance_types,
									node_min: c.node_min_size,
									node_desired: c.node_desired_size,
									node_max: c.node_max_size,
								}
							: null,
						network: n
							? {
									provision: n.provision_network,
									cidr: n.cidr_block,
									single_nat: n.single_nat_gateway,
								}
							: null,
						dns_enabled: components.dns?.enabled ?? false,
						databases: (components.databases ?? []).map((d) => ({
							name: d.name,
							engine: d.engine,
						})),
						caches: (components.caches ?? []).map((ch) => ({
							name: ch.name,
							engine: ch.engine,
						})),
						queues: names(components.queues),
						topics: names(components.topics),
						nosql: names(components.nosql_tables),
						secrets: names(components.secrets),
					},
				};
			},
		}),

		list_projects: tool({
			description:
				"List the user's projects (projects), flat under the org, with cloud provider, region, and status. PDP-gated read.",
			inputSchema: z.object({}),
			execute: async () => {
				const projects = await getProjects();
				return {
					projects: projects.map((p) => ({
						id: p.id,
						name: p.project_name,
						slug: p.slug,
						status: p.status,
						provider: p.cloud_provider,
						region: p.region,
						environment: p.environment_stage,
					})),
				};
			},
		}),

		list_jobs: tool({
			description: scopedEnvironmentId
				? `List recent provisioning jobs (plan/deploy/destroy/…) with status. Defaults to the jobs of environment ${scopedEnvironmentId} (the one this conversation is scoped to); pass environmentId to read another environment's. PDP-gated read.`
				: "List recent provisioning jobs (plan/deploy/destroy/…) with status; pass environmentId to narrow to one environment. PDP-gated read.",
			inputSchema: z.object({
				limit: z.number().int().positive().max(50).optional(),
				environmentId: z
					.string()
					.optional()
					.describe("Only jobs that ran against this environment."),
			}),
			execute: async ({ limit, environmentId }) => {
				const all = await getJobs();
				const envFilter = environmentId ?? scopedEnvironmentId;
				const matching = envFilter
					? all.filter((j) => j.environment_id === envFilter)
					: all;
				return {
					jobs: matching.slice(0, limit ?? 20).map((j) => ({
						id: j.id,
						type: j.job_type,
						status: j.status,
						project: j.project_name,
						environment_id: j.environment_id,
						provider: j.cloud_provider,
						created_at: j.created_at,
						completed_at: j.completed_at,
					})),
				};
			},
		}),

		get_job: tool({
			description: "Get one job's status + error by id. PDP-gated read.",
			inputSchema: z.object({ jobId: z.string() }),
			execute: async ({ jobId }) => {
				const j = await readJob(jobId);
				if (!j) return { error: "Job not found." };
				return {
					id: j.id,
					type: j.job_type,
					status: j.status,
					error: j.error_message,
					project_id: j.project_id,
					environment_id: j.environment_id,
					created_at: j.created_at,
					completed_at: j.completed_at,
				};
			},
		}),

		get_plan_result: tool({
			description:
				"Get a plan/deploy job's result: status, error, and the available output keys. PDP-gated read.",
			inputSchema: z.object({ jobId: z.string() }),
			execute: async ({ jobId }) => {
				const r = await readPlanResult(jobId);
				const meta = r.execution_metadata;
				return {
					status: r.status,
					error: r.error_message,
					output_keys: Object.keys(meta ?? {}),
					// The elench verification gate verdict + per-control report for this plan
					// (null until a PLAN job with the verify stage completes). Surfaced so the
					// assistant can present the proof before a deploy is approved.
					verify_verdict: meta?.verify_result?.verdict ?? null,
					verify_result: meta?.verify_result ?? null,
				};
			},
		}),

		get_drift_posture: tool({
			description:
				"Get a project's latest day-2 drift posture: whether the live infrastructure is in sync with what was provisioned, and which resources drifted. When the user names a project, call `list_projects` first and pass that project's `id`. PDP-gated read.",
			inputSchema: z.object({
				projectId: z.string().describe(PROJECT_ID_HINT),
				environmentId: z.string().optional(),
			}),
			execute: async ({ projectId, environmentId }) => {
				const p = await getLatestDriftPosture(projectId, environmentId);
				if (!p) {
					return {
						status: "no_data",
						message: "No drift detection has run for this project yet.",
					};
				}
				return {
					status: "ok",
					in_sync: p.inSync,
					drifted: p.drifted,
					details: p.details,
					scanned_at: p.scannedAt,
				};
			},
		}),

		list_runners: tool({
			description:
				"List the user's runners (execution agents) and their status/version. PDP-gated read.",
			inputSchema: z.object({}),
			execute: async () => {
				const runners = await getRunnersWithReleases();
				return {
					runners: runners.map((r) => ({
						id: r.id,
						name: r.name,
						operator: r.operator,
						status: r.status,
						version: r.version,
						online: r.status === "ONLINE",
					})),
				};
			},
		}),

		list_clusters: tool({
			description:
				"List provisioned/live clusters with endpoints, databases, and caches (no secrets), and the Kubernetes version each runs as read back from the cloud, with its end of support and drift. PDP-gated read.",
			inputSchema: z.object({}),
			execute: async () => {
				const clusters = await getClusters();
				return {
					// One entry per CLUSTER: a project runs one per environment, so the id is the cluster
					// row's (the id an @-mention of a cluster carries) and the project's travels beside it.
					clusters: clusters.map((c) => ({
						id: c.project_cluster ? c.project_cluster.id : c.id,
						project_id: c.id,
						name: c.project_name,
						region: c.region,
						environment: c.environment_stage,
						status: c.status,
						provider: c.cloud_identities?.provider ?? null,
						cluster: c.project_cluster
							? {
									name: c.project_cluster.cluster_name,
									endpoint: c.project_cluster.cluster_endpoint,
									version: c.project_cluster.cluster_version,
									argocd_url: c.project_cluster.argocd_url,
									status: c.project_cluster.status,
								}
							: null,
						databases: (c.project_databases ?? []).map((d) => ({
							name: d.name,
							engine: d.engine,
							endpoint: d.endpoint,
						})),
						caches: (c.project_caches ?? []).map((ch) => ({
							name: ch.name,
							engine: ch.engine,
						})),
						dns: c.project_dns
							? { domain: c.project_dns.domain_name, enabled: c.project_dns.enabled }
							: null,
						// The cluster's own control-plane nodes and how many are healthy (#10725): Hetzner only.
						control_plane_nodes: c.project_cluster ? c.project_cluster.control_plane_nodes : null,
						// The version the cloud reports the cluster RUNS (#10669); `cluster.version` above is the
						// design's. version_running is null unless version_state is read.
						...clusterVersionFields(
							c.project_cluster
								? c.project_cluster.version
								: clusterVersionView({ designedVersion: null, readbacks: { latest: null, lastRead: null }, now: new Date() }),
						),
					})),
				};
			},
		}),

		list_connectors: tool({
			description:
				"List pluggable provider connectors (dns/secrets/registry/observability/git/cloud), whether the user has connected each, and its health (connected, degraded, testing, failed, expired, unverified). PDP-gated read; never returns a credential.",
			inputSchema: z.object({}),
			execute: async () => {
				const connectors = await readConnectorsWithStatus();
				return {
					connectors: connectors.map((c) => ({
						slug: c.slug,
						name: c.name,
						category: c.category,
						status: c.status,
						connected: c.connected,
						token_health: c.token_health,
						health: connectorHealth(c),
						// A cloud connector's accounts, each with its own health and the times it was last
						// checked and last PASSED (the Connectors page's "checked … · last passed …").
						accounts: (c.accounts ?? []).map((a) => ({
							id: a.identityId,
							name: a.name,
							status: a.status,
							checked_at: a.testedAt ?? null,
							last_passed_at: a.passedAt ?? null,
						})),
					})),
				};
			},
		}),

		list_cloud_identities: tool({
			description:
				"List the user's VERIFIED cloud accounts (id, name, displayId, provider). Pick one before composing a stack; its provider determines valid service options.",
			inputSchema: z.object({}),
			execute: async () => ({ identities: await getVerifiedCloudIdentities() }),
		}),

		get_cached_resources: tool({
			description:
				"Get a cloud account's LIVE existing resources (VPCs/subnets/regions) from the asset inventory so you can suggest reusing a VPC or avoid CIDR clashes. PDP-gated read; never returns credentials.",
			inputSchema: z.object({ cloudIdentityId: z.string() }),
			execute: async ({ cloudIdentityId }) =>
				getCloudIdentityInventory(cloudIdentityId),
		}),

		get_org_usage: tool({
			description:
				"Get the active org's managed-runner usage this period: minutes used vs the plan's included allowance, overage minutes + estimated cost, running jobs, and the concurrency limit. The cost is `overage_cost_minor` in MINOR units with its ISO code in `overage_currency` (the org's billing currency: EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere) — read those two together and never assume dollars; `overage_cost_usd` is deprecated and null unless the currency is USD. Real numbers for a usage dashboard. PDP-gated read.",
			inputSchema: z.object({}),
			execute: async () => {
				const u = await getOrgUsage();
				return {
					plan: u.plan,
					used_minutes: u.usedMinutes,
					included_minutes: u.includedMinutes,
					overage_minutes: u.overageMinutes,
					// MINOR units with their ISO code, as `get_billing_summary`'s `unit_amount`
					// + `currency`: the estimate is in the org's billing currency (EUR in the
					// EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere). `overage_cost_usd` is the deprecated major-unit
					// key kept for widgets pinned before the pair existed; it is null unless the
					// currency really is USD, so it never states euros as dollars.
					overage_cost_minor: u.overageCost.minor,
					overage_currency: u.overageCost.currency,
					overage_cost_usd: u.overageCost.currency.toLowerCase() === "usd" ? u.overageCost.minor / 100 : null,
					pct: Number.isFinite(u.pct) ? u.pct : null,
					running_jobs: u.runningJobs,
					max_concurrent_jobs: u.maxConcurrentJobs,
					period_start: u.periodStart,
					period_end: u.periodEnd,
				};
			},
		}),

		get_ai_usage: tool({
			description:
				"Get the active org's standalone AI standing: the AI tier, included credits used in the rolling 5-hour session and the fixed week vs that tier's session/weekly caps (with reset times; session_reset_at is null when no usage is in the window), plus the remaining purchased top-up balance. PDP-gated read.",
			inputSchema: z.object({}),
			execute: async () => {
				const a = await getAiUsageSummary();
				return {
					enabled: a.enabled,
					tier: a.tier,
					session_used: a.sessionUsed,
					session_budget: a.sessionBudget,
					session_reset_at: a.sessionResetAt,
					weekly_used: a.weeklyUsed,
					weekly_budget: a.weeklyBudget,
					weekly_reset_at: a.weeklyResetAt,
					purchased_balance: a.purchasedBalance,
				};
			},
		}),

		get_billing_summary: tool({
			description:
				"Get the active org's plan/billing state: plan, lifecycle status, seats vs members, per-seat monthly amount, and current period end. The amount is `unit_amount` in MINOR units (cents) with its ISO code in `currency` — read those two together and never assume dollars. `unit_amount_usd` is a deprecated major-unit field kept for older pinned widgets; it is null unless the currency really is USD. Secret-free (no Stripe ids or card data). PDP-gated read.",
			inputSchema: z.object({}),
			execute: async () => {
				const b = await getBillingSummary();
				// ── THE WIRE NAME IS KEPT; THE AMOUNT MOVES TO A PAIR (#4176 part b) ───────────
				//
				// `unit_amount_usd` is not an internal field, so retiring it is a COMPATIBILITY
				// question and not a rename. Two readers hold it and neither is this repo's type
				// checker:
				//
				//   1. The model. A tool's output shape is part of the prompt contract, and a
				//      renamed key in a replayed transcript is a field the assistant has already
				//      reasoned about and can no longer find.
				//   2. `thread_widgets.data` — a PERSISTED jsonb snapshot of exactly this object
				//      (`lib/db/schema/widgets.ts`), re-parsed at render time by the zod schemas
				//      in `components/agent/widgets/registry.tsx`. Every billing widget a user
				//      has already pinned holds the old key. It is `nullish()`, so dropping the
				//      key does not fail the parse — the row silently renders an em dash, which
				//      is the worst of the available failures.
				//
				// So the key stays and the amount moves to `unit_amount` + `currency`, which is
				// what the widget and the model are told to read. What DOES change is that the
				// old key is no longer allowed to lie: it is emitted only when the currency is
				// genuinely USD, because a EUR subscription put euros in a field named `_usd`
				// and that is the defect #4176 was opened for. Already-pinned snapshots are
				// unaffected either way — they render from whatever they recorded, exactly as
				// they do today.
				const unitAmount = b.unitAmount;
				const isUsd = unitAmount !== null && unitAmount.currency.toLowerCase() === "usd";
				return {
					hosted: b.hosted,
					has_org: b.hasOrg,
					plan: b.plan,
					status: b.status,
					state: b.state,
					seats: b.seats,
					member_count: b.memberCount,
					/** MINOR units, paired with `currency`. Prefer this. */
					unit_amount: unitAmount?.minor ?? null,
					/** ISO 4217, Stripe's lower case. Null exactly when `unit_amount` is. */
					currency: unitAmount?.currency ?? null,
					/** DEPRECATED, major units, USD only. Kept for pinned widgets — see above. */
					unit_amount_usd: isUsd ? unitAmount.minor / 100 : null,
					cancel_at_period_end: b.cancelAtPeriodEnd,
					current_period_end: b.currentPeriodEnd,
				};
			},
		}),
	};
}
