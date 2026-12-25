// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE CANVAS DOMAIN'S READS (ADR 0005 D1, #6119). Everything the project's Architecture board reads
// lives here as a plain server function, served over GET by the procedures at the bottom and
// prefetched in-process by the Architecture page so the board's first paint carries it.
//
// The bodies MOVED here from the `"use server"` modules that used to serve them as actions:
//   · readEnvironmentStatus      ← app/server/actions/component-status.ts (deleted)
//   · readProjectAddons          ← app/server/actions/addons.ts getProjectAddons
//   · readProjectByoCharts       ← app/server/actions/byo-charts.ts getProjectByoCharts
//   · readProjectChartWorkloads  ← app/server/actions/byo-charts.ts getProjectChartWorkloads
//   · readEnvironmentJobs        ← app/server/actions/canvas-jobs.ts getEnvironmentJobs
//   · readIdentityCapabilities   ← app/server/actions/capabilities.ts (deleted)
//   · readDestroyTree            ← app/server/actions/projects.ts getDestroyTree (deleted; the CLI's
//                                  destroy-tree route reads it from here too)
// Their authorization is unchanged: each still asks the PDP first and then bounds its rows by the
// actor's org (or runs under RLS). The actor is the one the read router bound for the request's
// ADDRESS (`lib/rpc/base.ts`), never the session's org.
//
// Two reads are served without moving: `cloudInventory` calls `getCloudIdentityInventory`
// (app/server/actions/cloud-resources.ts, now a plain server module — the assistant's read tool
// shares it), and `iacSource` calls `getIacSource` in-process (app/server/actions/byo-iac.ts belongs
// to another unit's scope).

import { and, asc, desc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type {
	AddonInstallState,
	AddonMarketItem,
	ProjectAddonsView,
} from "@/app/server/actions/addons";
import type { ByoChartState, ChartWorkloadState } from "@/app/server/actions/byo-charts";
import { getIacSource } from "@/app/server/actions/byo-iac";
import type { EnvironmentJobsPage } from "@/app/server/actions/canvas-jobs";
import { getCloudIdentityInventory } from "@/app/server/actions/cloud-resources";
import { getLatestEnvironmentCost } from "@/app/server/actions/cost";
import { getProjectAsFormData } from "@/app/server/actions/projects";
import { resolveActiveEnvironmentId } from "@/app/server/actions/resolve";
import type { NodeKind } from "@/components/design-project/canvas/graph/types";
import type {
	CapabilityAxis,
	CapabilityBag,
} from "@/components/design-project/canvas/inspector/config-schema";
import { ActionRefusal } from "@/lib/actions/result";
import { createdAfterPlan } from "@/lib/approvals/plan-binding";
import { NO_DEFAULT_ENVIRONMENT } from "@/lib/canvas/write-refusals";
import { ADDON_CATALOG, addOnDeprecationView } from "@/lib/addons/catalog";
import { redactAddonSecrets } from "@/lib/addons/secrets";
import { authorize } from "@/lib/authz/guard";
import {
	EMPTY_ENVIRONMENT_STATUS,
	externalStatusKey,
	lifecycleRefusal,
	planStaleReason,
	resolveDeployState,
	type ComponentServerStatus,
	type DeployRefusal,
	type EnvironmentStatus,
	type IacEnvironment,
	type PartialDeploy,
	type PlanDeployed,
	type ReviewPlan,
} from "@/lib/canvas/component-status";
import { attributeDrift, kindForResourceType, type DriftTarget } from "@/lib/canvas/drift-map";
import { buildIacInventory, parsePlanInventory } from "@/lib/canvas/iac-inventory";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { CloudNotOfferedError, isCloudOffered } from "@/lib/cloud-providers/availability";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { getServiceDb, withActorScope } from "@/lib/db";
import {
	type EnvFootprint,
	envFootprint,
	liveDeployedHashSql,
	partialDeploySql,
	tornDownSql,
} from "@/lib/db/env-status";
import {
	buildDestroyTree,
	type DestroyTreeNode,
	readLiveFabricTenants,
} from "@/lib/queries/destroy-tree";
import { serviceBindingsByOwner } from "@/lib/db/normalized-reads";
import { readUnpricedReason } from "@/lib/plan/cost-estimate";
import { designWritesOfEnvironment } from "@/lib/projects/design-revision";
import { readPendingRegionMove } from "@/lib/projects/region-move-write";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";
import { parsePlanJSON } from "@/lib/plan/parse-plan";
import { queryEnvironmentJobsPage } from "@/lib/queries/environment-jobs";
import { KEYSET_DEFAULT_LIMIT, type KeysetPageRequest, keysetPageInput } from "@/lib/queries/keyset";
import { assertProjectCloudOffered } from "@/lib/queries/projects";
import {
	account,
	auditLog,
	cloudIdentities,
	environmentDrift,
	environmentProbes,
	gitPrPlans,
	gitPullRequests,
	jobs,
	member,
	projectAddons,
	projectCaches,
	projectChartWorkloads,
	projectCluster,
	projectContainerRegistries,
	projectDatabases,
	projectDns,
	projectEnvironments,
	projectHelmRegistries,
	projectIacSources,
	projectNetwork,
	projectNosqlTables,
	projectQueues,
	projectRepositories,
	projectSecrets,
	projectServices,
	projectStorageBuckets,
	projectTopics,
	projects,
	runners,
	user,
} from "@/lib/db/schema";
import type { ComponentStatus } from "@/lib/db/schema/enums";
import { githubRepoName } from "@/lib/addons/gitops-bump/github";
import { gitopsModeRefusal } from "@/lib/git/gitops-support";
import type { ChangePullRequestState } from "@/lib/git/change-pr/change-pr";
import type { ManagementState } from "@/lib/management-mode/switch";
import type { PullRequestAttribution } from "@/lib/git/pr-loop/opened-via";
import type { SyncCheckInput, SyncFailure, SyncRoute } from "@/lib/git/sync/summary";
import { readGitopsDeployStatus } from "@/lib/gitops/deploy-status";
import { structuralHash } from "@/lib/promotions/diff";
import {
	getCacheTierCapabilities,
	getCacheVersionCapabilities,
	getDatabaseCapabilities,
	getDbInstanceClassCapabilities,
	getInstanceTypeCapabilities,
	getK8sVersionCapabilities,
	getNosqlCapability,
	getRegionCapabilities,
} from "@/lib/queries/capabilities";
import { query } from "@/lib/rpc/base";
import type { DriftDetail } from "@/types/jsonb.types";


/**
 * The active environment of a project, as `resolveActiveEnvironmentId` resolves it — but a project
 * whose environment does not resolve for this actor (another org's project, a deleted environment)
 * is a typed NOT_FOUND (`lib/rpc/base.ts`), not an internal error. Any other failure is rethrown.
 */
export async function resolveEnvironment(
	projectId: string,
	environmentId: string | null | undefined,
): Promise<string> {
	try {
		return await resolveActiveEnvironmentId(projectId, environmentId);
	} catch (error) {
		if (error instanceof Error && error.message === NO_DEFAULT_ENVIRONMENT) {
			throw new ActionRefusal("not-found", "Environment not found.");
		}
		throw error;
	}
}

// ── Environment status: the board's one round-trip of server truth ─────────────────────────────
//
// The server half of canvas node status (W3). Every state below already existed in the database:
// component_status on each project_* table, the env's in-flight job, environment_drift,
// environment_probes. This is the single round-trip that brings them to the canvas, keyed by
// nodeStatusKey() — the join key the canvas was designed around from the start.

/** A component row reduced to what status needs. `name` is absent for singleton kinds. */
type StatusRow = {
	status: ComponentStatus;
	status_message: string | null;
	name?: string;
	/** Output columns written by the deploy finalizer (endpoint / argocd_url / …). */
	outputs?: Record<string, string | null | undefined>;
};

/** Singleton component tables — one row per environment, keyed in the canvas by kind alone. */
const SINGLETON_TABLES = [
	["network", projectNetwork],
	["cluster", projectCluster],
	["dns", projectDns],
] as const;

/** Array component tables — many rows per environment, keyed by `kind:name`. */
const ARRAY_TABLES = [
	["database", projectDatabases],
	["cache", projectCaches],
	["queue", projectQueues],
	["topic", projectTopics],
	["nosql", projectNosqlTables],
	["secret", projectSecrets],
	["bucket", projectStorageBuckets],
	["registry", projectContainerRegistries],
	["helm_registry", projectHelmRegistries],
	["service", projectServices],
] as const;

/** A job the env is still working through. */
const IN_FLIGHT = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/**
 * The partial deploy an environment's footprint says it holds, with the deploy to show for it: the
 * latest DEPLOY on the environment that failed or was cancelled. Null for any footprint but
 * `partial`. The footprint is the one rule (`partialDeploySql`) that also settles where a plan leaves
 * the environment, so the board and the environment's status cannot disagree about it.
 */
async function readPartialDeploy(
	db: ReturnType<typeof getServiceDb>,
	envId: string,
	footprint: EnvFootprint,
): Promise<PartialDeploy | null> {
	if (footprint !== "partial") return null;
	const [last] = await db
		.select({ id: jobs.id, status: jobs.status })
		.from(jobs)
		.where(
			and(
				eq(jobs.environment_id, envId),
				eq(jobs.job_type, "DEPLOY"),
				inArray(jobs.status, ["FAILED", "CANCELLED"]),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	return {
		jobId: last?.id ?? null,
		outcome: last?.status === "CANCELLED" ? "cancelled" : "failed",
	};
}

/**
 * Live server status for every component in one environment, plus the env-wide facts the canvas
 * needs to resolve a node's state (the in-flight job, whether the design has moved ahead of what's
 * deployed, cluster liveness, and any drift we couldn't attribute).
 *
 * PDP-gated (`view`). The component/drift/probe tables are RLS-less project children, so — exactly
 * as in `getLatestDriftPosture` — the org boundary is enforced HERE by joining to the parent project
 * and filtering on the caller's org. The service db bypasses RLS, so that predicate IS the tenancy
 * wall: a foreign project UUID returns nothing even though the org-wide PDP grant let `authorize()`
 * through.
 */
export async function readEnvironmentStatus(
	projectId: string,
	environmentId?: string | null,
): Promise<EnvironmentStatus> {
	const actor = await authorize("view", { type: "project", id: projectId });
	const db = getServiceDb();

	// An absent/unresolvable id falls back to the project's default environment — the same rule the
	// Architecture page itself uses, so the canvas and its status can never disagree about WHICH
	// environment they're describing.
	const resolvedEnvId = await resolveActiveEnvironmentId(
		projectId,
		environmentId ?? undefined,
	).catch(() => null);
	if (!resolvedEnvId) return EMPTY_ENVIRONMENT_STATUS;

	// The tenancy wall: this environment must belong to a project in the caller's org.
	const [env] = await db
		.select({
			id: projectEnvironments.id,
			name: projectEnvironments.name,
			stage: projectEnvironments.stage,
			status: projectEnvironments.status,
			// The fingerprint of the deployed design, NULL once the environment was torn down: a row
			// written before the destroy path cleared the column must not read as deployed (beta-r3).
			deployed_config_hash: liveDeployedHashSql(),
			last_deployed_at: projectEnvironments.last_deployed_at,
			// A successful DESTROY with no successful DEPLOY after it: the environment's own jobs say
			// it was torn down. Bound like `partial_deploy`, for the same reason.
			torn_down: tornDownSql(sql`${resolvedEnvId}::uuid`),
			// Whether a deploy began applying and never succeeded (#9449). The id is bound as a
			// parameter, not passed as the column: drizzle renders a column in a select-list `sql`
			// unqualified, and inside this subquery a bare "id" would resolve to jobs.id.
			partial_deploy: partialDeploySql(sql`${resolvedEnvId}::uuid`),
		})
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(
			and(
				eq(projectEnvironments.id, resolvedEnvId),
				eq(projectEnvironments.project_id, projectId),
				eq(projects.org_id, actor.orgId),
			),
		)
		.limit(1);
	if (!env) return EMPTY_ENVIRONMENT_STATUS;
	const envId = env.id;

	const components: Record<string, ComponentServerStatus> = {};
	const targets: DriftTarget[] = [];

	// Singletons — keyed by kind (nodeStatusKey's singleton branch).
	await Promise.all(
		SINGLETON_TABLES.map(async ([kind, table]) => {
			const [row] = await db
				.select({ status: table.status, status_message: table.status_message })
				.from(table)
				.where(
					and(eq(table.project_id, projectId), eq(table.environment_id, envId)),
				)
				.limit(1);
			if (!row) return;
			addComponent(components, targets, kind, row);
		}),
	);

	// Array kinds — keyed by `kind:name`, matching the component tables' (project, env, name)
	// uniqueness.
	await Promise.all(
		ARRAY_TABLES.map(async ([kind, table]) => {
			const rows = await db
				.select({
					name: table.name,
					status: table.status,
					status_message: table.status_message,
				})
				.from(table)
				.where(
					and(eq(table.project_id, projectId), eq(table.environment_id, envId)),
				);
			for (const row of rows) addComponent(components, targets, kind, row);
		}),
	);

	// The deploy's OUTPUTS — the connection details the finalizer writes and the product never
	// showed. Fetched per-table because the column names differ (a cluster has an endpoint and an
	// ArgoCD URL; a database has a writer and a reader).
	const [clusterOut, dbOut, cacheOut, registryOut] = await Promise.all([
		db
			.select({
				cluster_endpoint: projectCluster.cluster_endpoint,
				argocd_url: projectCluster.argocd_url,
			})
			.from(projectCluster)
			.where(
				and(
					eq(projectCluster.project_id, projectId),
					eq(projectCluster.environment_id, envId),
				),
			)
			.limit(1)
			.then((r) => r[0]),
		db
			.select({
				name: projectDatabases.name,
				endpoint: projectDatabases.endpoint,
				reader_endpoint: projectDatabases.reader_endpoint,
			})
			.from(projectDatabases)
			.where(
				and(
					eq(projectDatabases.project_id, projectId),
					eq(projectDatabases.environment_id, envId),
				),
			),
		db
			.select({
				name: projectCaches.name,
				endpoint: projectCaches.endpoint,
				reader_endpoint: projectCaches.reader_endpoint,
			})
			.from(projectCaches)
			.where(
				and(
					eq(projectCaches.project_id, projectId),
					eq(projectCaches.environment_id, envId),
				),
			),
		db
			.select({
				name: projectContainerRegistries.name,
				repository_url: projectContainerRegistries.repository_url,
			})
			.from(projectContainerRegistries)
			.where(
				and(
					eq(projectContainerRegistries.project_id, projectId),
					eq(projectContainerRegistries.environment_id, envId),
				),
			),
	]);

	setOutputs(components, "cluster", [
		["API endpoint", clusterOut?.cluster_endpoint],
		["ArgoCD", clusterOut?.argocd_url],
	]);
	for (const row of dbOut) {
		setOutputs(components, `database:${row.name}`, [
			["Writer", row.endpoint],
			["Reader", row.reader_endpoint],
		]);
	}
	for (const row of cacheOut) {
		setOutputs(components, `cache:${row.name}`, [
			["Endpoint", row.endpoint],
			["Reader", row.reader_endpoint],
		]);
	}
	for (const row of registryOut) {
		setOutputs(components, `registry:${row.name}`, [["Repository", row.repository_url]]);
	}

	const [activeJobRow, recentJobRows, recordedDrift, probeRow] = await Promise.all([
		db
			.select({ id: jobs.id, job_type: jobs.job_type, status: jobs.status })
			.from(jobs)
			.where(
				and(
					eq(jobs.project_id, projectId),
					eq(jobs.environment_id, envId),
					eq(jobs.org_id, actor.orgId),
					inArray(jobs.status, [...IN_FLIGHT]),
				),
			)
			.orderBy(desc(jobs.created_at))
			.limit(1)
			.then((r) => r[0]),
		// Recent history (any status) — the Activity tab + Overview recent-activity read this.
		db
			.select({
				id: jobs.id,
				job_type: jobs.job_type,
				status: jobs.status,
				created_at: jobs.created_at,
			})
			.from(jobs)
			.where(
				and(
					eq(jobs.project_id, projectId),
					eq(jobs.environment_id, envId),
					eq(jobs.org_id, actor.orgId),
				),
			)
			.orderBy(desc(jobs.created_at))
			.limit(8),
		db
			.select({
				details: environmentDrift.details,
				scanned_at: environmentDrift.scanned_at,
			})
			.from(environmentDrift)
			.where(eq(environmentDrift.environment_id, envId))
			.orderBy(desc(environmentDrift.scanned_at))
			.limit(1)
			.then((r) => r[0]),
		db
			.select({
				reachable: environmentProbes.reachable,
				message: environmentProbes.message,
			})
			.from(environmentProbes)
			.where(eq(environmentProbes.environment_id, envId))
			.orderBy(desc(environmentProbes.probed_at))
			.limit(1)
			.then((r) => r[0]),
	]);

	// A drift posture recorded before a teardown describes infrastructure that is gone: not read.
	const driftRow = env.torn_down === true ? undefined : recordedDrift;
	const partialDeploy = await readPartialDeploy(
		db,
		envId,
		envFootprint(env.last_deployed_at != null, env.partial_deploy === true),
	);
	const cost = await getLatestEnvironmentCost(projectId, envId).catch(() => null);
	const deployState = resolveDeployState(
		env.deployed_config_hash,
		await readDesignHash(projectId, envId, env.deployed_config_hash),
	);
	// A released environment is refused whatever its cloud (#6927), so its cloud is not read.
	const deployRefusal = lifecycleRefusal(env.status) ?? (await readDeployRefusal(actor, projectId));

	// GitOps wiring + ArgoCD health (#574) — the Deploy tab's read model, shared here so
	// canvas badges ride the same poll. Best-effort: a read failure must not blank the board.
	const gitops = await readGitopsDeployStatus(projectId, envId).catch(() => null);
	if (gitops) {
		// Per-service ArgoCD health/sync onto the service nodes — the fields existed on
		// ComponentServerStatus since W3 but were never populated (the classic dead slot).
		for (const row of gitops.services) {
			const component = components[`service:${row.name}`];
			if (!component) continue;
			component.health = row.health;
			component.sync = row.sync;
		}
	}

	// Is this environment governed by a bring-your-own IaC module? If so its component rows are
	// INERT — designed but never provisioned, because the module replaced the template — and the
	// architecture is the module's own resources.
	const iac = await getIacEnvironment(projectId, envId);

	let unattributed: DriftDetail[];

	if (iac) {
		// EXACT-ADDRESS attribution. A BYO module's resources ARE Terraform addresses, and so are the
		// drift details and the cost lines — so they join on the nose, with no heuristic.
		//
		// This also closes a real bug: attributing a BYO module's drift through the type→kind + name
		// heuristic below badged the INERT design rows, so a customer module's `aws_eks_*` drift
		// showed up on a design cluster node that does not exist in their cloud. The board lied.
		unattributed = attributeToIacGroups(components, iac, driftRow?.details ?? [], cost);
	} else {
		// Template env: attribute each drifted resource back onto the node that designed it. Anything
		// we can't place (unknown resource type, or an ambiguous kind) rolls up to the environment —
		// never dropped.
		const attribution = attributeDrift(driftRow?.details ?? [], targets);
		unattributed = attribution.unattributed;
		for (const [key, details] of attribution.byKey) {
			const component = components[key];
			if (component) component.drift = details;
		}

		// Cost, from the environment's last PLAN. Infracost prices by Terraform ADDRESS — the same key
		// drift uses — so a cost line lands on the card that designed it via the same map. Lines we can't
		// place still count toward the environment total; they're just not shown on a card, which is the
		// same honesty rule as drift: never attribute a number to a resource it might not belong to.
		if (cost) {
			for (const line of cost.resources) {
				const kind = kindForResourceType(line.resourceType);
				if (!kind) continue;
				const candidates = targets.filter((t) => t.kind === kind);
				// Only attribute when it's unambiguous — one node of that kind, or one whose name the
				// address actually contains.
				const match =
					candidates.length === 1
						? candidates[0]
						: candidates.find((t) => t.name && line.address.includes(t.name));
				if (!match) continue;
				const component = components[match.key];
				if (!component) continue;
				component.monthlyCost = (component.monthlyCost ?? 0) + line.monthlyCost;
				// Keep the line itself, not just the running total — the Cost tab shows the itemised
				// breakdown (Terraform address → monthly), not only the rollup.
				(component.costLines ??= []).push({
					address: line.address,
					monthlyCost: line.monthlyCost,
				});
			}
		}
	}

	return {
		components,
		activeJob: activeJobRow
			? {
					id: activeJobRow.id,
					type: activeJobRow.job_type,
					status: activeJobRow.status,
				}
			: null,
		updatePending: deployState === "ahead",
		deployState,
		partialDeploy,
		// Torn down by a DESTROY, or marked destroyed by hand (which writes no job). Never while a
		// deploy that stopped part-way may have left resources.
		destroyed: partialDeploy === null && (env.torn_down === true || env.status === "DESTROYED"),
		deployRefusal,
		probe: probeRow
			? { reachable: probeRow.reachable, message: probeRow.message }
			: null,
		unattributedDrift: unattributed,
		driftScannedAt: driftRow?.scanned_at.toISOString() ?? null,
		monthlyCost: cost?.totalMonthly ?? null,
		costCapturedAt: cost?.capturedAt ?? null,
		recentJobs: recentJobRows.map((j) => ({
			id: j.id,
			type: j.job_type,
			status: j.status,
			createdAt: j.created_at.toISOString(),
		})),
		environment: { id: env.id, name: env.name, stage: env.stage, status: env.status },
		iac,
		gitops,
	};
}

/**
 * Resolve the BYO IaC module governing this environment, and derive its architecture.
 *
 * Two inventory sources, in strict precedence (see lib/canvas/iac-inventory.ts): the last
 * SUCCESSFUL plan's `resource_changes` (exact, count/for_each-expanded — and the same addresses
 * cost/drift/verify speak), else the IAC_SCAN's declared skeleton, which lands for free at attach
 * time with no cloud credentials. Returns null for a template environment.
 */
async function getIacEnvironment(
	projectId: string,
	envId: string,
): Promise<IacEnvironment | null> {
	const db = getServiceDb();
	const [row] = await db
		.select()
		.from(projectIacSources)
		.where(
			and(
				eq(projectIacSources.project_id, projectId),
				eq(projectIacSources.environment_id, envId),
				eq(projectIacSources.enabled, true),
			),
		)
		.limit(1);
	if (!row) return null;

	// The last SUCCESSFUL plan for this env — its resource_changes are the real, expanded inventory.
	const [planJob] = await db
		.select({ metadata: jobs.execution_metadata })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				eq(jobs.environment_id, envId),
				eq(jobs.job_type, "PLAN"),
				// A destroy plan (#7455) lists what a teardown removes, not the design's inventory.
				eq(jobs.destroy_plan, false),
				eq(jobs.status, "SUCCESS"),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);

	const planMembers = parsePlanInventory(planJob?.metadata?.plan_result ?? null);
	const groups = buildIacInventory({
		scanResources: row.scan_report?.resources ?? null,
		planMembers,
	});

	return {
		source: {
			repoUrl: row.repo_url,
			ref: row.ref,
			path: row.path,
			commitSha: row.commit_sha,
			deployedCommitSha: row.deployed_commit_sha,
			scanStatus: row.scan_status,
			// An unscanned module is an honest unknown, not a pass — the deploy gate treats it as
			// blocking, and so must the board.
			scanOk: row.scan_report ? row.scan_report.ok : null,
			status: row.status,
			statusMessage: row.status_message,
		},
		groups,
		// Filled by attributeToIacGroups, which already walks the cost lines.
		costByAddress: {},
		// Root output names ride the same env round-trip as groups (flag-independent), so the bind
		// sheet's facet→output picker has choices even when the BYO-IaC fetch flag is off (#823).
		outputs: row.scan_report?.outputs ?? [],
	};
}

/**
 * Attribute drift and cost onto the external cards by EXACT Terraform address, and register each
 * group in `components` so the canvas resolves it through the same channel as every other node.
 *
 * Returns the drift that belongs to no group — a resource the module builds but neither the scan nor
 * the last plan knows about (e.g. it was added since). It rolls up to the environment rather than
 * being pinned to a card it may not belong to, exactly as unattributable template drift does.
 */
function attributeToIacGroups(
	components: Record<string, ComponentServerStatus>,
	iac: IacEnvironment,
	details: DriftDetail[],
	cost: { resources: { address: string; monthlyCost: number }[] } | null,
): DriftDetail[] {
	const groups = iac.groups;

	// address → group key. One pass, so attribution is O(resources), not O(resources × groups).
	const owner = new Map<string, string>();
	for (const group of groups) {
		for (const member of group.members) owner.set(member.address, group.key);
	}

	for (const group of groups) {
		components[externalStatusKey(group.key)] = {
			// A BYO module applies atomically, so every card in it shares the MODULE's lifecycle
			// (project_iac_sources.status, which finalizeDeployment now writes). The per-group
			// refinement — which of these resources the last plan would still change — happens
			// client-side in `resolveExternalStatus`, where the plan actions live.
			lifecycle: iac.source.status,
			message: iac.source.statusMessage,
			drift: [],
		};
	}

	const unattributed: DriftDetail[] = [];
	for (const detail of details) {
		const key = owner.get(detail.address);
		const component = key ? components[externalStatusKey(key)] : undefined;
		if (component) component.drift.push(detail);
		else unattributed.push(detail);
	}

	for (const line of cost?.resources ?? []) {
		const key = owner.get(line.address);
		const component = key ? components[externalStatusKey(key)] : undefined;
		if (!component) continue; // still counts toward the env total; just not shown on a card
		component.monthlyCost = (component.monthlyCost ?? 0) + line.monthlyCost;
		// Per-address, so a card's panel can say WHICH resource costs the money.
		iac.costByAddress[line.address] =
			(iac.costByAddress[line.address] ?? 0) + line.monthlyCost;
	}

	return unattributed;
}

/**
 * The saved design's `structuralHash`, for the comparison `getEnvReconcileStates` also makes
 * (`structuralHash(design) !== deployed_config_hash`), so the canvas badge and the environment card
 * give one answer. Null when there is no deployed hash to compare it with (the design is not read),
 * and null when reading the design throws (e.g. a since-deleted cloud identity): the status read
 * then answers `in-sync` for a deployed environment (`resolveDeployState`) and does not fail.
 */
async function readDesignHash(
	projectId: string,
	environmentId: string,
	deployedHash: string | null,
): Promise<string | null> {
	if (!deployedHash) return null;
	try {
		return structuralHash((await getProjectAsFormData(projectId, environmentId)).formData);
	} catch {
		return null;
	}
}

/**
 * Why the project may not be planned or deployed, or null. The one reason today is a cloud account
 * on a cloud this deployment does not offer, asked through `assertProjectCloudOffered`
 * (lib/queries/projects.ts) so this read and the check it reports cannot disagree. This is a read:
 * it refuses nothing. Any error other than that refusal is rethrown.
 */
async function readDeployRefusal(
	actor: Awaited<ReturnType<typeof authorize>>,
	projectId: string,
): Promise<DeployRefusal | null> {
	try {
		await withActorScope(actor, (tx) => assertProjectCloudOffered(tx, projectId));
		return null;
	} catch (error) {
		if (error instanceof CloudNotOfferedError) {
			return { reason: "cloud-not-offered", message: error.message };
		}
		throw error;
	}
}

/** Attach the non-empty outputs to a component, if it exists. */
function setOutputs(
	components: Record<string, ComponentServerStatus>,
	key: string,
	pairs: [string, string | null | undefined][],
) {
	const component = components[key];
	if (!component) return;
	const outputs = pairs
		.filter((p): p is [string, string] => !!p[1])
		.map(([label, value]) => ({ label, value }));
	if (outputs.length) component.outputs = outputs;
}

/** Record one component row under its canvas key, and register it as a drift-attribution target. */
function addComponent(
	components: Record<string, ComponentServerStatus>,
	targets: DriftTarget[],
	kind: NodeKind,
	row: StatusRow,
) {
	const key = row.name ? `${kind}:${row.name}` : kind;
	components[key] = {
		lifecycle: row.status,
		message: row.status_message,
		drift: [],
	};
	targets.push({ key, kind, name: row.name });
}

// ── Add-ons ────────────────────────────────────────────────────────────────────────────────────

/**
 * The catalog joined with an environment's install state — the Add-ons page payload. Resolves
 * the active environment (the given one, else the project default) since add-ons are
 * environment-scoped.
 */
export async function readProjectAddons(
	projectId: string,
	environmentId?: string | null,
): Promise<ProjectAddonsView> {
	const actor = await authorize("view", { type: "project", id: projectId });
	const envId = await resolveEnvironment(projectId, environmentId);

	// `project_addons` / `project_repositories` are RLS-less project-child tables, so the
	// org boundary is enforced HERE, not by a policy: join to the parent project and filter
	// on the caller's org (mirrors lib/queries/evidence.ts queryOrgEvidence and drift.ts).
	// The service db bypasses RLS, so the explicit `projects.org_id = actor.orgId` predicate
	// is the tenancy wall — a foreign project UUID yields no rows even though the org-blind
	// PDP grant let authorize() through. Using actor.orgId (not withActorScope on
	// actor.userId) keeps it correct for Teams orgs (project owned by another member).
	const db = getServiceDb();
	const rows = await db
		.select({
			addon_id: projectAddons.addon_id,
			enabled: projectAddons.enabled,
			mode: projectAddons.mode,
			values: projectAddons.values,
			values_yaml: projectAddons.values_yaml,
			version: projectAddons.version,
			status: projectAddons.status,
			health: projectAddons.health,
			sync_status: projectAddons.sync_status,
			last_synced_at: projectAddons.last_synced_at,
			gitops_bump: projectAddons.gitops_bump,
		})
		.from(projectAddons)
		.innerJoin(projects, eq(projectAddons.project_id, projects.id))
		.where(
			and(
				eq(projectAddons.project_id, projectId),
				eq(projectAddons.environment_id, envId),
				eq(projects.org_id, actor.orgId),
			),
		);
	// GitOps mode needs a destination apps repo on this environment.
	const [repo] = await db
		.select({ repo: projectRepositories.apps_destination_repo })
		.from(projectRepositories)
		.innerJoin(projects, eq(projectRepositories.project_id, projects.id))
		.where(
			and(
				eq(projectRepositories.project_id, projectId),
				eq(projectRepositories.environment_id, envId),
				eq(projects.org_id, actor.orgId),
			),
		)
		.limit(1);
	const hasAppsRepo = Boolean(repo?.repo);
	const byId = new Map(rows.map((r) => [r.addon_id, r]));

	const items: AddonMarketItem[] = ADDON_CATALOG.map((def) => {
		const row = byId.get(def.id);
		const install: AddonInstallState | null = row
			? {
					enabled: row.enabled,
					mode: row.mode,
					// Secrets redacted for the client — a set/unset marker, never the stored ciphertext.
					values: redactAddonSecrets(def, row.values ?? {}),
					valuesYaml: row.values_yaml,
					version: row.version,
					status: row.status,
					health: row.health,
					sync: row.sync_status,
					lastSyncedAt: row.last_synced_at?.toISOString() ?? null,
					// The bump pull request, for the card's link (#6549). A number, URL and state; no secret.
					gitopsBump: row.gitops_bump ?? null,
				}
			: null;
		return {
			id: def.id,
			name: def.name,
			category: def.category,
			icon: def.icon,
			summary: def.summary,
			docsUrl: def.docsUrl,
			license: def.license,
			chart: def.chart,
			version: def.version,
			securityRelease: def.securityRelease ?? null,
			deprecated: addOnDeprecationView(def),
			namespace: def.namespace,
			requires: def.requires ?? [],
			fields: def.fields,
			install,
		};
	});

	return {
		environmentId: envId,
		items,
		hasAppsRepo,
		appsRepoName: githubRepoName(repo?.repo),
		gitopsRefusal: gitopsModeRefusal(repo?.repo),
	};
}

// ── BYO Helm charts ───────────────────────────────────────────────────────────────────────────

/** Reads the BYO charts attached to an environment — the canvas renders one chart node each. */
export async function readProjectByoCharts(
	projectId: string,
	environmentId?: string | null,
): Promise<{ environmentId: string; charts: ByoChartState[] }> {
	const actor = await authorize("view", { type: "project", id: projectId });
	const envId = await resolveEnvironment(projectId, environmentId);
	const rows = await withActorScope(actor, async (tx) =>
		tx
			.select()
			.from(projectAddons)
			.where(
				and(
					eq(projectAddons.project_id, projectId),
					eq(projectAddons.environment_id, envId),
					eq(projectAddons.source, "byo"),
				),
			),
	);
	const charts: ByoChartState[] = rows.map((r) => ({
		id: r.addon_id,
		repoUrl: r.chart_repo ?? "",
		chartPath: r.chart_path ?? "",
		ref: r.version ?? "HEAD",
		namespace: r.namespace ?? "default",
		values: r.values ?? {},
		valuesYaml: r.values_yaml,
		status: r.status,
		health: r.health,
		sync: r.sync_status,
		lastSyncedAt: r.last_synced_at?.toISOString() ?? null,
		scanStatus: r.scan_status,
		scanReport: r.scan_report ?? null,
		scannedAt: r.scanned_at?.toISOString() ?? null,
	}));
	return { environmentId: envId, charts };
}

/**
 * Reads the DESCRIBED workloads of an environment's BYO charts (W5 Path A) — the canvas renders each
 * as a service-like child of its chart node (joined back to the chart's slug via the addon uuid).
 * Empty until a CHART_SCAN has run with the describe flag on.
 */
export async function readProjectChartWorkloads(
	projectId: string,
	environmentId?: string | null,
): Promise<{ environmentId: string; workloads: ChartWorkloadState[] }> {
	const actor = await authorize("view", { type: "project", id: projectId });
	const envId = await resolveEnvironment(projectId, environmentId);
	const { rows, bindingsByWorkload } = await withActorScope(actor, async (tx) => {
		const rows = await tx
			.select({
				id: projectChartWorkloads.id,
				chartId: projectAddons.addon_id,
				name: projectChartWorkloads.name,
				kind: projectChartWorkloads.workload_kind,
				rendered: projectChartWorkloads.rendered,
				config: projectChartWorkloads.config,
				valuePaths: projectChartWorkloads.value_paths,
			})
			.from(projectChartWorkloads)
			.innerJoin(
				projectAddons,
				eq(projectChartWorkloads.addon_id, projectAddons.id),
			)
			.where(
				and(
					eq(projectChartWorkloads.project_id, projectId),
					eq(projectChartWorkloads.environment_id, envId),
				),
			);
		// Bindings live in the service_bindings child table (JSONB dropped, #1426).
		const bindingsByWorkload = await serviceBindingsByOwner(tx, {
			serviceIds: [],
			chartWorkloadIds: rows.map((r) => r.id),
		});
		return { rows, bindingsByWorkload };
	});
	return {
		environmentId: envId,
		workloads: rows.map((r) => ({
			id: r.id,
			chartId: r.chartId,
			name: r.name,
			kind: r.kind,
			rendered: r.rendered,
			bindings: bindingsByWorkload.get(r.id) ?? [],
			config: r.config,
			valuePaths: r.valuePaths,
		})),
	};
}

// ── The environment's jobs (the Activity card) ────────────────────────────────────────────────

/**
 * The environment must belong to the project, in the actor's org. A miss is a typed NOT_FOUND
 * (`lib/rpc/base.ts`), so the Activity card renders "not found", never an empty history.
 */
async function assertEnvironmentInOrg(projectId: string, environmentId: string, orgId: string) {
	const [env] = await getServiceDb()
		.select({ id: projectEnvironments.id })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(
			and(
				eq(projectEnvironments.id, environmentId),
				eq(projectEnvironments.project_id, projectId),
				eq(projects.org_id, orgId),
			),
		)
		.limit(1);
	if (!env) throw new ActionRefusal("not-found", "Environment not found.");
}

/**
 * The environment's jobs — the activity card. Scoped to ONE environment, because the board only
 * ever shows one, and a project-wide list would attribute another environment's failure to the
 * design you're looking at.
 *
 * Keyset-paged on the console's one contract (`queryEnvironmentJobsPage`, LST-10 #7492): newest
 * first by `created_at` to the millisecond, the id breaking ties. The floating rail this used to
 * feed took the newest eight and stopped, so an environment's history ended wherever the list did.
 * The cursor arrives already decoded — a malformed one was refused by the input schema as a 400.
 */
export async function readEnvironmentJobs(
	projectId: string,
	environmentId: string,
	page: KeysetPageRequest = { limit: KEYSET_DEFAULT_LIMIT },
): Promise<EnvironmentJobsPage> {
	const actor = await authorize("view", { type: "project", id: projectId });
	await assertEnvironmentInOrg(projectId, environmentId, actor.orgId);
	return queryEnvironmentJobsPage({ orgId: actor.orgId, projectId, environmentId }, page);
}

// ── The review plan: the environment's latest plan, and whether it is the one to deploy ────────

/** The job types that change what is deployed, or carry a snapshot a later deploy applies. */
const RUN_JOB_TYPES = ["BUILD", "DEPLOY", "DESTROY"] as const;

/** A SHA-256 as the runner compares it: exactly 64 lowercase hex characters. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The environment's design revision: the id of its latest design-write audit row, as a decimal
 * string, or `"0"` when it has none. A save to another environment of the project does not count
 * (lib/projects/design-revision.ts), so it cannot make this environment's plan stale. With `asOfJobId`, only rows written at or before that job was queued
 * count, which gives the revision that job was queued at; the two timestamps are compared in the
 * database, at its precision. The read uses the service db, which bypasses RLS, so the org boundary
 * is the join to the project's org here.
 */
async function readDesignRevision(
	projectId: string,
	environmentId: string,
	orgId: string,
	asOfJobId: string | null,
): Promise<string> {
	const [row] = await getServiceDb()
		.select({ id: auditLog.id })
		.from(auditLog)
		.innerJoin(projects, eq(auditLog.project_id, projects.id))
		.where(
			and(
				designWritesOfEnvironment(projectId, environmentId),
				eq(projects.org_id, orgId),
				asOfJobId
					? lte(
							auditLog.created_at,
							sql`(select created_at from jobs where id = ${asOfJobId}::uuid)`,
						)
					: undefined,
			),
		)
		.orderBy(desc(auditLog.id))
		.limit(1);
	return String(row?.id ?? 0);
}

/** The counts of a stored plan result; null when there is none or it does not parse as a plan. */
function planCounts(planResult: Record<string, unknown> | undefined): ReviewPlan["summary"] {
	if (!planResult) return null;
	try {
		return parsePlanJSON(planResult).counts;
	} catch {
		return null;
	}
}

/**
 * The environment's latest PLAN job and whether it is the plan to deploy (`ReviewPlan`): a deploy
 * from the board is offered only for a plan this read calls `current`. It is a read and enforces
 * nothing; the deploy path makes its own checks.
 *
 * `view`, like the board's other reads. The environment is resolved as they resolve it (a null id
 * is the project's default) and must belong to the project in the actor's org, else NOT_FOUND.
 * Every row is bounded by project, environment and org.
 *
 * `current` is decided by `planStaleReason` from three facts read here: the plan job's status, the
 * design revision it was queued at against the saved one, and whether a build, deploy or destroy of
 * the environment was queued after it.
 */
export async function readReviewPlan(
	projectId: string,
	environmentId?: string | null,
): Promise<ReviewPlan> {
	const actor = await authorize("view", { type: "project", id: projectId });
	const envId = await resolveEnvironment(projectId, environmentId);
	await assertEnvironmentInOrg(projectId, envId, actor.orgId);
	const db = getServiceDb();
	const inEnvironment = and(
		eq(jobs.project_id, projectId),
		eq(jobs.environment_id, envId),
		eq(jobs.org_id, actor.orgId),
	);

	const [plan] = await db
		.select({
			id: jobs.id,
			status: jobs.status,
			created_at: jobs.created_at,
			metadata: jobs.execution_metadata,
			// Who ran it, for the unpriced line: the pricing key is named only to a self-hosted runner's
			// owner (lib/plan/cost-estimate.ts, unpricedSentence).
			runner_operator: runners.operator,
		})
		.from(jobs)
		.leftJoin(runners, eq(jobs.runner_id, runners.id))
		// The board's plan is the latest APPLY plan: a destroy plan (#7455) is not a plan of the design.
		.where(and(inEnvironment, eq(jobs.job_type, "PLAN"), eq(jobs.destroy_plan, false)))
		.orderBy(desc(jobs.created_at), desc(jobs.id))
		.limit(1);

	const savedRevision = await readDesignRevision(projectId, envId, actor.orgId, null);
	// Where the environment's resources are against where its saved design puts it: a move the review
	// warns about, whichever surface saved it (the board, the CLI or apply_design_patch).
	const regionMove = await readPendingRegionMove(db, envId);
	if (!plan) {
		const staleReason = planStaleReason({
			status: null,
			planRevision: null,
			savedRevision,
			runSincePlan: false,
		});
		return {
			environmentId: envId,
			planJobId: null,
			status: null,
			createdAt: null,
			summary: null,
			cost: null,
			costUnpricedReason: null,
			runnerOperator: null,
			designRevision: null,
			savedRevision,
			digest: null,
			current: staleReason === null,
			staleReason,
			regionMove,
			deployed: null,
		};
	}

	const designRevision = await readDesignRevision(projectId, envId, actor.orgId, plan.id);
	// Two rows are enough to tell "only this plan's own deploy ran" from "something else ran too".
	const laterRuns = await db
		.select({
			id: jobs.id,
			job_type: jobs.job_type,
			status: jobs.status,
			plan_job_id: jobs.plan_job_id,
			completed_at: jobs.completed_at,
		})
		.from(jobs)
		.where(
			and(
				inEnvironment,
				inArray(jobs.job_type, [...RUN_JOB_TYPES]),
				createdAfterPlan(plan.id),
				// Not the run that is applying THIS plan while it is still in flight: a first deploy read
				// "OUT OF DATE — Something ran on this environment after this plan" seconds after Deploy
				// was pressed (beta-r3/beta-az, 2026-12-22). Once that run ends the plan is spent — the
				// state it was computed against has moved — so an ended run still counts. Null-safe: a
				// run with no plan id is never this plan's.
				sql`not coalesce(${jobs.plan_job_id} = ${plan.id} and ${jobs.status} in ('QUEUED', 'CLAIMED', 'PROCESSING'), false)`,
			),
		)
		.orderBy(asc(jobs.created_at), asc(jobs.id))
		.limit(2);
	const deployed = await readOwnDeploy(db, projectId, envId, plan.id, laterRuns);
	// The plan's own stored breakdown, through the reader the job page and MCP share
	// (lib/plan/plan-cost.ts) — not a second copy of it that may never have been written.
	const totals = readPlanCostTotals(plan.metadata?.cost_breakdown);
	const cost = totals && totals.totalMonthly !== null ? { totalMonthly: totals.totalMonthly, currency: totals.currency } : null;

	const receiptDigest = plan.metadata?.verify_receipt?.receipt?.plan_sha256;
	const staleReason = planStaleReason({
		status: plan.status,
		planRevision: designRevision,
		savedRevision,
		runSincePlan: laterRuns.length > 0,
	});
	return {
		environmentId: envId,
		planJobId: plan.id,
		status: plan.status,
		createdAt: plan.created_at.toISOString(),
		summary: planCounts(plan.metadata?.plan_result),
		cost,
		costUnpricedReason: cost ? null : readUnpricedReason(plan.metadata?.cost_estimate),
		runnerOperator: plan.runner_operator ?? null,
		designRevision,
		savedRevision,
		digest: receiptDigest && SHA256_HEX.test(receiptDigest) ? receiptDigest : null,
		current: staleReason === null,
		staleReason,
		regionMove,
		deployed,
	};
}

/** A job queued after the plan, as {@link readReviewPlan} reads it. */
interface LaterRun {
	id: string;
	job_type: string;
	status: string;
	plan_job_id: string | null;
	completed_at: Date | null;
}

/**
 * The plan's own successful deploy, when that is the ONLY run queued after the plan; null otherwise.
 * Pure: the rows are the read's later runs, at most two of them.
 *
 * After a deploy succeeds, the plan it applied is spent, and the staleness rule still says so
 * (`run-since-plan`). What changes is the sentence: "Something ran on this environment after this
 * plan" described the plan's own deploy as a stranger's run, and told the person who had just
 * deployed it that their plan was out of date (2026-12-23). Any other later run — a second deploy, a
 * build, a destroy, or this plan's deploy failing — keeps the old answer.
 */
export function ownSuccessfulDeploy(planJobId: string, laterRuns: readonly LaterRun[]): LaterRun | null {
	if (laterRuns.length !== 1) return null;
	const [run] = laterRuns;
	if (!run || run.job_type !== "DEPLOY" || run.status !== "SUCCESS" || run.plan_job_id !== planJobId) return null;
	return run;
}

/**
 * {@link ReviewPlan.deployed}: the plan's own successful deploy ({@link ownSuccessfulDeploy}), with the
 * environment's cluster for the board's link to it. Reads the cluster only when there is such a
 * deploy, so the common read stays as it was.
 */
async function readOwnDeploy(
	db: ReturnType<typeof getServiceDb>,
	projectId: string,
	envId: string,
	planJobId: string,
	laterRuns: readonly LaterRun[],
): Promise<PlanDeployed | null> {
	const run = ownSuccessfulDeploy(planJobId, laterRuns);
	if (!run) return null;
	const [cluster] = await db
		.select({ id: projectCluster.id })
		.from(projectCluster)
		.where(and(eq(projectCluster.project_id, projectId), eq(projectCluster.environment_id, envId)))
		.limit(1);
	return {
		jobId: run.id,
		completedAt: run.completed_at ? run.completed_at.toISOString() : null,
		clusterId: cluster?.id ?? null,
	};
}

// ── Capabilities: what a cloud identity can actually launch ───────────────────────────────────

/** Rows=0 with a stamp this fresh is read as "still enumerating" rather than "nothing to report". */
const SYNCING_WINDOW_MS = 5 * 60_000;

/**
 * The provider as a cloud with a provisioning-option catalog that this deployment offers
 * (`isCloudOffered`), or null. A wider `cloud_provider` value, and a cloud that is not offered,
 * are both null, and the caller then answers the empty bag.
 */
function asCatalogued(p: string): CloudProviderSlug | null {
	return isCloudProviderSlug(p) && isCloudOffered(p) ? p : null;
}

/**
 * Everything the canvas pickers need for one cloud identity, in one round trip.
 *
 * `region` scopes the axes that are genuinely per-region. Pass null and those axes are SKIPPED and
 * reported as `catalog`: reading them region-less returns the union across regions, which yields a
 * false "launchable" for a type that is only launchable somewhere else — worse than no signal. It
 * also bounds the payload (AWS enumerates ~700 instance types).
 */
export async function readIdentityCapabilities(
	cloudIdentityId: string,
	region?: string | null,
): Promise<CapabilityBag> {
	const actor = await authorize("view", {
		type: "cloud_identity",
		id: cloudIdentityId,
	});

	// Derive the provider (and the sync stamp) from the identity itself, under withActorScope so
	// Postgres RLS is the tenancy wall. `cloud_identities` carries the `owner_all` policy, so there
	// is no reason to reach for the RLS-bypassing service role here and re-implement the boundary as
	// a hand-written org predicate — a predicate is only as good as the column it names, and RLS is
	// the wall that is actually tested.
	const [identity] = await withActorScope(actor, (tx) =>
		tx
			.select({
				provider: cloudIdentities.provider,
				syncedAt: cloudIdentities.capabilities_synced_at,
			})
			.from(cloudIdentities)
			.where(eq(cloudIdentities.id, cloudIdentityId))
			.limit(1),
	);

	if (!identity) return emptyBag();

	// `cloud_provider` is wider than the catalogued set: digitalocean/civo have no capability lane
	// and no static option catalog, so there is nothing to resolve for them. Narrow explicitly and
	// return the empty bag — every picker then shows exactly what it shows today.
	const provider = asCatalogued(identity.provider);
	if (!provider) return emptyBag();
	const scoped = region ?? null;

	const [
		regions,
		instanceTypes,
		k8sVersions,
		database,
		dbInstanceClasses,
		cacheTiers,
		cacheVersions,
		nosql,
		inventory,
	] = await Promise.all([
		getRegionCapabilities(cloudIdentityId, provider),
		scoped ? getInstanceTypeCapabilities(cloudIdentityId, provider, scoped) : [],
		getK8sVersionCapabilities(cloudIdentityId, provider),
		getDatabaseCapabilities(cloudIdentityId, provider),
		// NOT engine-filtered here: the bag is fetched once per node and the engine can change without
		// a refetch, so the whole SKU set is carried and `dbInstanceClassOptions` narrows on render.
		getDbInstanceClassCapabilities(cloudIdentityId, provider),
		scoped ? getCacheTierCapabilities(cloudIdentityId, provider, scoped) : [],
		getCacheVersionCapabilities(cloudIdentityId, provider),
		getNosqlCapability(cloudIdentityId, provider),
		getCloudIdentityInventory(cloudIdentityId).catch(() => ({
			networks: [],
			subnets: [],
			regions: [],
		})),
	]);

	// `launchable === undefined` marks a static fallback row, so it doubles as the provenance signal
	// for every axis except regions (whose reader reports its own source).
	const sourceOf = (rows: { launchable?: string }[]): "account" | "catalog" =>
		rows.some((r) => r.launchable !== undefined) ? "account" : "catalog";

	const axisSource: Record<CapabilityAxis, "account" | "catalog"> = {
		region: regions.source,
		instance_type: scoped ? sourceOf(instanceTypes) : "catalog",
		k8s_version: sourceOf(k8sVersions),
		database: sourceOf(database.engines),
		// These two have no catalog fallback at all, so their readers return [] rather than static rows:
		// any row is account data, and none means there is nothing to show (see `provenanceNote`).
		db_instance_class: dbInstanceClasses.length > 0 ? "account" : "catalog",
		cache_tier: scoped ? sourceOf(cacheTiers) : "catalog",
		cache_version: cacheVersions.length > 0 ? "account" : "catalog",
		nosql: nosql.launchable !== undefined ? "account" : "catalog",
		placement: inventory.networks.length > 0 ? "account" : "catalog",
	};

	// `state` describes the CAPABILITY sync (it is derived from capabilities_synced_at), so placement
	// is deliberately excluded: inventory is populated by a different sweeper, and an account with
	// synced VPCs but no capability rows would otherwise report "ready" while it is still enumerating.
	const CAPABILITY_AXES: CapabilityAxis[] = [
		"region",
		"instance_type",
		"k8s_version",
		"database",
		"db_instance_class",
		"cache_tier",
		"cache_version",
		"nosql",
	];
	const anyAccount = CAPABILITY_AXES.some((axis) => axisSource[axis] === "account");

	return {
		identityId: cloudIdentityId,
		provider,
		region: scoped,
		state: syncState(anyAccount, identity.syncedAt),
		axisSource,
		regions: regions.codes,
		instanceTypes: instanceTypes.map((r) => ({
			value: r.value,
			label:
				r.vcpu != null && r.memoryGb != null
					? `${r.label} · ${r.vcpu} vCPU / ${r.memoryGb} GB`
					: r.label,
			launchable: r.launchable,
			launchableReason: r.launchableReason ?? null,
		})),
		k8sVersions: k8sVersions.map((r) => ({
			value: r.version,
			label: r.version,
			launchable: r.launchable,
			launchableReason: r.launchableReason ?? null,
		})),
		// The engine's OWN label, not a composite with the version (#1351): the version is its own
		// picker now, so folding it into the engine label would make the two axes disagree.
		dbEngines: database.engines.map((r) => ({
			value: r.value,
			label: r.label,
			versions: r.versions,
			launchable: r.launchable,
			launchableReason: r.launchableReason ?? null,
		})),
		// The SKU's memory is the only thing that makes one comparable to another at a glance; where the
		// provider doesn't report it the label stays the bare SKU rather than claiming a size.
		dbInstanceClasses: dbInstanceClasses.map((r) => ({
			value: r.value,
			label: r.memoryGb != null ? `${r.label} · ${r.memoryGb} GB` : r.label,
			engine: r.engine,
			launchable: r.launchable,
			launchableReason: r.launchableReason ?? null,
		})),
		cacheVersions: cacheVersions.map((r) => ({
			value: r.version,
			label: r.version,
			launchable: r.launchable,
			launchableReason: r.launchableReason ?? null,
		})),
		cacheTiers: cacheTiers.map((r) => ({
			value: r.value,
			label:
				r.memoryGb != null
					? `${r.label} · ${r.memoryGb} GB${r.cost ? ` (${r.cost})` : ""}`
					: r.label,
			launchable: r.launchable,
			launchableReason: r.launchableReason ?? null,
		})),
		// The key-type SHAPE is static provider metadata, not an enumerated axis — the account verdict
		// applies to the service as a whole, so it rides on every key type.
		nosqlKeyTypes: nosql.available
			? nosql.config.keyTypes.map((k) => ({
					value: k.value,
					label: k.label,
					launchable: nosql.launchable,
					launchableReason: nosql.launchableReason ?? null,
				}))
			: [],
		networks: inventory.networks.map((n) => ({
			nativeId: n.native_id,
			name: n.name,
			region: n.region,
			cidrBlock: n.cidr_block,
			isDefault: Boolean(n.is_default),
		})),
		subnets: inventory.subnets.map((s) => ({
			nativeId: s.native_id,
			name: s.name,
			region: s.region,
			cidrBlock: s.cidr_block,
			isDefault: false,
			availabilityZone: s.availability_zone,
			isPublic: Boolean(s.is_public),
			// The subnet's parent is stored as the cloud_networks ROW id; the picker matches on the
			// native id, so resolve it against the networks we just read.
			networkRowId:
				inventory.networks.find((n) => n.id === s.network_id)?.native_id ?? null,
		})),
	};
}

/**
 * Honest sync state. `claimDueCapability` stamps `capabilities_synced_at` BEFORE enumerating, so
 * "rows=0 with a recent stamp" is genuinely ambiguous between in-flight and produced-nothing. The
 * window is an approximation, not a fact — a real `capabilities_sync_status` column would settle it,
 * but that needs the board-mutex'd migration and this must not block on one.
 */
function syncState(
	anyAccountRows: boolean,
	syncedAt: Date | null,
): CapabilityBag["state"] {
	if (anyAccountRows) return "ready";
	if (syncedAt === null) return "syncing";
	return Date.now() - syncedAt.getTime() < SYNCING_WINDOW_MS ? "syncing" : "ready";
}

function emptyBag(): CapabilityBag {
	const catalog: Record<CapabilityAxis, "account" | "catalog"> = {
		region: "catalog",
		instance_type: "catalog",
		k8s_version: "catalog",
		database: "catalog",
		db_instance_class: "catalog",
		cache_tier: "catalog",
		cache_version: "catalog",
		nosql: "catalog",
		placement: "catalog",
	};
	return {
		identityId: null,
		provider: null,
		region: null,
		state: "idle",
		axisSource: catalog,
		regions: [],
		instanceTypes: [],
		k8sVersions: [],
		dbEngines: [],
		dbInstanceClasses: [],
		cacheTiers: [],
		cacheVersions: [],
		nosqlKeyTypes: [],
		networks: [],
		subnets: [],
	};
}

// ── The destroy tree: what destroying the environment destroys (#5249, #5261) ─────────────────

/**
 * The DESTROY TREE of an environment: the environment plus every live tenant placed on the Fabric it
 * owns, in the order a cascade destroys them — tenants first, the owner last. A non-dedicated
 * environment's tree is itself alone. Read by the board's Destroy (which asks BEFORE it offers to
 * destroy, so the tenants it names are seen first) and by `alethia project destroy --cascade`.
 *
 * `view`, not `destroy`: it reveals nothing the environment list does not, and showing someone what
 * a destroy WOULD do must not require being allowed to do it.
 *
 * A named environment is read EXACTLY — never the project's default in its place — and only inside
 * the actor's org: the PDP's answer for an org-wide role does not bind the project id it was asked
 * about, so the row is joined to its project's org. A null environment means the project's default.
 *
 * The board's Destroy (`destroyEnvironmentAction`) resolves its target through THIS read too and
 * queues the destroy on the environment it returns, so the tree the dialog shows and the environment
 * the destroy takes cannot disagree: a stale id is a not-found for both, never the default.
 */
export async function readDestroyTree(
	projectId: string,
	environmentId: string | null | undefined,
): Promise<{ environmentId: string; tree: DestroyTreeNode[] }> {
	const actor = await authorize("view", { type: "project", id: projectId });
	return withActorScope(actor, async (tx) => {
		const [target] = await tx
			.select({
				id: projectEnvironments.id,
				name: projectEnvironments.name,
				project_id: projectEnvironments.project_id,
				fabric_id: projectEnvironments.fabric_id,
				placement_mode: projectEnvironments.placement_mode,
				status: projectEnvironments.status,
			})
			.from(projectEnvironments)
			.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
			.where(
				and(
					eq(projectEnvironments.project_id, projectId),
					eq(projects.org_id, actor.orgId),
					environmentId
						? eq(projectEnvironments.id, environmentId)
						: eq(projectEnvironments.is_default, true),
				),
			)
			.limit(1);
		if (!target) throw new ActionRefusal("not-found", "Environment not found.");
		const tenants = await readLiveFabricTenants(tx, target);
		return { environmentId: target.id, tree: buildDestroyTree(target, tenants) };
	});
}

/** One environment's line of a pull request's "Alethia plan" check, as the board shows it. */
export interface GitPlanLine {
	environment: string;
	/** The plan row's status (`git_pr_plans.status`). */
	status: "queued" | "running" | "succeeded" | "failed" | "skipped" | "superseded";
	/** What the plan changes, once it succeeded and its result parses; null otherwise. */
	counts: ReviewPlan["summary"];
	/** The plan's verify verdict (`pass`, `fail`, …), once it has one. */
	verdict: string | null;
}

/**
 * The project's open change pull request (GIT-G9, G9b): its number and address, its conflict status
 * with what that names (components for `component_conflict`, target parts for `target_moved`), and the
 * plan check's lines for its current head — empty until the loop has planned that head.
 */
export interface GitOpenChange {
	number: number;
	url: string;
	conflict: "none" | "base_moved" | "component_conflict" | "target_moved";
	names: string[];
	plan: GitPlanLine[];
}

/**
 * What the Architecture board shows about where a project's design lives (GIT-G7b, #6937): the
 * management state (mode, design repository, branch and file, the commit last synced and where the
 * last merge's sync stands); for a git-managed project, where its latest change render stands
 * (`change`: rendering, opened, or refused); and the change pull request still open on GitHub
 * (`open`), which a later refused render does not hide.
 */
export interface GitBoardState {
	management: ManagementState;
	change: ChangePullRequestState | null;
	open: GitOpenChange | null;
	/** The last merge into the design branch and what its sync recorded; null before any merge. */
	lastMerge: GitLastMerge | null;
	/**
	 * Every open pull request into the design branch the loop follows, however it was opened (the
	 * board, the CLI, an agent, a push, a re-scan), newest first, at most {@link DESIGN_PULL_REQUESTS_MAX}.
	 */
	pullRequests: GitDesignPullRequest[];
}

/** How many open pull requests the board lists: a design file has a handful open at once. */
export const DESIGN_PULL_REQUESTS_MAX = 25;

/** An open pull request on the design file, as the board's list shows it (canvas section 8). */
export interface GitDesignPullRequest {
	number: number;
	url: string;
	kind: "proposal" | "change" | "external";
	/** How it was opened and for whom (display only; lib/git/pr-loop/opened-via.ts). */
	attribution: PullRequestAttribution;
	/** Its GitHub author, and the org member that login is linked to, when it is. */
	author: { login: string | null; memberName: string | null };
	/** The org member Alethia's writer opened it for (board, CLI, agent), when there is one. */
	openedForName: string | null;
	/** The "Alethia plan" lines of its current head. */
	plan: GitPlanLine[];
}

/** One environment's road after a merge, in the sync check's own words. */
export interface GitMergeEnvironment {
	environment: string;
	route: SyncRoute;
	/** `ROUTE_TEXT` of the route. */
	text: string;
	/** Why the merge did not count as the approval, in `BLOCKER_TEXT`'s words. */
	blockers: string[];
}

/**
 * The last merge into the design branch, as its sync recorded it (lib/git/sync/recorded.ts): the
 * outcome, the failure's reason in the check's words, each environment's road, the check run, and
 * when the board synced it (ISO, null until it did).
 */
export interface GitLastMerge {
	number: number;
	mergeSha: string;
	outcome: SyncCheckInput["outcome"] | null;
	failure: { reason: SyncFailure; text: string } | null;
	environments: GitMergeEnvironment[];
	checkUrl: string | null;
	syncedAt: string | null;
}

/**
 * The plan lines of pull request `number` of repository row `repoRowId` at its current head, in org
 * `orgId`. Service role, bounded by the org on both rows; the caller authorized `view` on the project
 * whose open change this is.
 */
async function readPlanLines(orgId: string, repoRowId: string, number: number): Promise<GitPlanLine[]> {
	const rows = await getServiceDb()
		.select({
			environment: projectEnvironments.name,
			status: gitPrPlans.status,
			metadata: jobs.execution_metadata,
		})
		.from(gitPullRequests)
		.innerJoin(
			gitPrPlans,
			and(eq(gitPrPlans.pull_request_id, gitPullRequests.id), eq(gitPrPlans.head_sha, gitPullRequests.head_sha)),
		)
		.innerJoin(projectEnvironments, eq(projectEnvironments.id, gitPrPlans.environment_id))
		.leftJoin(jobs, eq(jobs.id, gitPrPlans.plan_job_id))
		.where(
			and(
				eq(gitPullRequests.repo_id, repoRowId),
				eq(gitPullRequests.number, number),
				eq(gitPullRequests.org_id, orgId),
				eq(gitPrPlans.org_id, orgId),
			),
		)
		.orderBy(asc(projectEnvironments.name));
	return rows.map((r) => ({
		environment: r.environment,
		status: r.status,
		counts: r.status === "succeeded" ? planCounts(r.metadata?.plan_result) : null,
		verdict: r.metadata?.verify_result?.verdict ?? null,
	}));
}

/**
 * The last merge of `projectId`'s design target as the board shows it, worded server-side from the
 * sync check's closed vocabularies. `repository` (`owner/name`) builds the check run's address.
 */
async function readLastMerge(projectId: string, orgId: string, repository: string | null): Promise<GitLastMerge | null> {
	const [{ readDesignSource }, { readLastMergeReport }, { BLOCKER_TEXT, FAILURE_TEXT, ROUTE_TEXT }] = await Promise.all([
		import("@/lib/git/sync/last-merge"),
		import("@/lib/git/sync/recorded"),
		import("@/lib/git/sync/summary"),
	]);
	const source = await readDesignSource(projectId, orgId);
	if (!source?.repoRowId || !source.branch) return null;
	const merge = await readLastMergeReport(projectId, source.repoRowId, source.branch);
	if (!merge) return null;
	const report = merge.report;
	const input = report?.input ?? null;
	const synced = input?.outcome === "synced" || input?.outcome === "no_change" || input?.outcome === "switched";
	return {
		number: merge.pullRequestNumber,
		mergeSha: merge.mergeSha,
		outcome: input?.outcome ?? null,
		failure: input?.outcome === "failed" ? { reason: input.reason, text: FAILURE_TEXT[input.reason] } : null,
		environments:
			input?.outcome === "synced"
				? input.environments.map((e) => ({
						environment: e.name,
						route: e.route,
						text: ROUTE_TEXT[e.route],
						blockers: (e.blockers ?? []).map((b) => BLOCKER_TEXT[b]),
					}))
				: [],
		checkUrl:
			report?.check_run_id && repository ? `https://github.com/${repository}/runs/${encodeURIComponent(report.check_run_id)}` : null,
		syncedAt: synced && report && source.lastSyncedSha === merge.mergeSha ? report.reported_at : null,
	};
}

/**
 * The open pull requests into `branch` of repository row `repoRowId` in org `orgId`, with their plan
 * lines and who opened them. Names are read only for members of `orgId`: a GitHub login linked to a
 * person outside the org stays a login. Service role, bounded by the org on every row.
 */
async function readDesignPullRequests(orgId: string, repository: string, repoRowId: string, branch: string): Promise<GitDesignPullRequest[]> {
	const [{ describeAttribution }, { GITHUB_AUTH_PROVIDER_ID }] = await Promise.all([
		import("@/lib/git/pr-loop/opened-via"),
		import("@/lib/git/github-app/user-link"),
	]);
	const db = getServiceDb();
	const rows = await db
		.select({
			id: gitPullRequests.id,
			number: gitPullRequests.number,
			kind: gitPullRequests.kind,
			authorId: gitPullRequests.author_id,
			authorLogin: gitPullRequests.author_login,
			openedVia: gitPullRequests.opened_via,
			openedForUserId: gitPullRequests.opened_for_user_id,
			agentHint: gitPullRequests.agent_hint,
		})
		.from(gitPullRequests)
		.where(
			and(
				eq(gitPullRequests.repo_id, repoRowId),
				eq(gitPullRequests.base_ref, branch),
				eq(gitPullRequests.state, "open"),
				eq(gitPullRequests.org_id, orgId),
			),
		)
		.orderBy(desc(gitPullRequests.number))
		.limit(DESIGN_PULL_REQUESTS_MAX);
	if (rows.length === 0) return [];
	const ids = rows.map((r) => r.id);
	const [planRows, linked] = await Promise.all([
		db
			.select({ pullRequestId: gitPrPlans.pull_request_id, environment: projectEnvironments.name, status: gitPrPlans.status, metadata: jobs.execution_metadata })
			.from(gitPrPlans)
			.innerJoin(gitPullRequests, and(eq(gitPullRequests.id, gitPrPlans.pull_request_id), eq(gitPullRequests.head_sha, gitPrPlans.head_sha)))
			.innerJoin(projectEnvironments, eq(projectEnvironments.id, gitPrPlans.environment_id))
			.leftJoin(jobs, eq(jobs.id, gitPrPlans.plan_job_id))
			.where(and(inArray(gitPrPlans.pull_request_id, ids), eq(gitPrPlans.org_id, orgId)))
			.orderBy(asc(projectEnvironments.name)),
		(async () => {
			const authorIds = rows.map((r) => r.authorId).filter((id): id is string => id !== null);
			const forIds = rows.map((r) => r.openedForUserId).filter((id): id is string => id !== null);
			const accounts =
				authorIds.length === 0
					? []
					: await db
							.select({ githubId: account.accountId, userId: account.userId })
							.from(account)
							.where(and(eq(account.providerId, GITHUB_AUTH_PROVIDER_ID), inArray(account.accountId, authorIds)));
			const userIds = [...new Set([...forIds, ...accounts.map((a) => a.userId)])];
			const names =
				userIds.length === 0
					? []
					: await db
							.select({ id: user.id, name: user.name, email: user.email })
							.from(user)
							.innerJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgId)))
							.where(inArray(user.id, userIds));
			const nameOf = new Map(names.map((n) => [n.id, n.name || n.email]));
			// A GitHub account linked to two users names nobody (user-link.ts's rule).
			const byGithub = new Map<string, string | null>();
			for (const a of accounts) byGithub.set(a.githubId, byGithub.has(a.githubId) ? null : a.userId);
			return { nameOf, byGithub };
		})(),
	]);
	return rows.map((r) => {
		const linkedUser = r.authorId ? (linked.byGithub.get(r.authorId) ?? null) : null;
		return {
			number: r.number,
			url: `https://github.com/${repository}/pull/${r.number}`,
			kind: r.kind,
			attribution: describeAttribution(r),
			author: { login: r.authorLogin, memberName: linkedUser ? (linked.nameOf.get(linkedUser) ?? null) : null },
			openedForName: r.openedForUserId ? (linked.nameOf.get(r.openedForUserId) ?? null) : null,
			plan: planRows
				.filter((p) => p.pullRequestId === r.id)
				.map((p) => ({
					environment: p.environment,
					status: p.status,
					counts: p.status === "succeeded" ? planCounts(p.metadata?.plan_result) : null,
					verdict: p.metadata?.verify_result?.verdict ?? null,
				})),
		};
	});
}

/**
 * The board's git state for `projectId`. `view` on the project, then every read in the actor's org:
 * the management read and the open-change read bound their rows by it, the change read runs under RLS.
 */
export async function readGitBoard(projectId: string): Promise<GitBoardState> {
	const actor = await authorize("view", { type: "project", id: projectId });
	// Loaded when read, not when this module loads: the git loop's graph is large, and every importer
	// of the canvas reads (the board's write actions among them) would otherwise carry it.
	const [{ readManagementState }, { readChangePullRequestState }, { readOpenChange }] = await Promise.all([
		import("@/lib/management-mode/switch"),
		import("@/lib/git/change-pr/change-pr"),
		import("@/lib/git/change-pr/open-change"),
	]);
	const management = await readManagementState(actor, projectId);
	if (management.mode !== "git") return { management, change: null, open: null, lastMerge: null, pullRequests: [] };
	const { readDesignSource } = await import("@/lib/git/sync/last-merge");
	const source = await readDesignSource(projectId, actor.orgId);
	const [change, history, lastMerge, pullRequests] = await Promise.all([
		readChangePullRequestState(actor, projectId),
		readOpenChange(projectId, actor.orgId),
		readLastMerge(projectId, actor.orgId, management.repository),
		source?.repoRowId && source.branch && management.repository
			? readDesignPullRequests(actor.orgId, management.repository, source.repoRowId, source.branch)
			: Promise.resolve([]),
	]);
	const opened = history.open;
	if (!opened) return { management, change, open: null, lastMerge, pullRequests };
	const { outcome } = opened;
	return {
		management,
		change,
		lastMerge,
		pullRequests,
		open: {
			number: outcome.number,
			url: outcome.url,
			conflict: outcome.conflict,
			names: outcome.conflict === "target_moved" ? (outcome.moved ?? []) : (outcome.conflicts ?? []),
			plan: await readPlanLines(actor.orgId, opened.target.repoRowId, outcome.number),
		},
	};
}

// ── The procedures ─────────────────────────────────────────────────────────────────────────────

/** A project and one of its environments; a null environment means the project's default one. */
const environmentInput = z.object({
	projectId: z.string().uuid(),
	environmentId: z.string().uuid().nullable(),
});

/** The input of {@link canvasRouter}'s environment-scoped reads. */
export type CanvasEnvironmentInput = z.infer<typeof environmentInput>;

/**
 * The canvas domain's read procedures (ADR 0005 D1, #6119). Every one is a GET (the `query` base),
 * prefetched by the Architecture page where it is first-paint data and invalidated by the
 * real-time bus (`lib/query/topics.ts`) instead of polled.
 */
export const canvasRouter = {
	/** The environment's server truth: component lifecycles, the in-flight job, drift, cost, IaC. */
	environmentStatus: query
		.input(environmentInput)
		.handler(({ input }) => readEnvironmentStatus(input.projectId, input.environmentId)),
	/** The environment's latest plan, and whether it is the plan to deploy. */
	reviewPlan: query
		.input(environmentInput)
		.handler(({ input }) => readReviewPlan(input.projectId, input.environmentId)),
	/** The add-on catalog joined with the environment's install state. */
	addons: query
		.input(environmentInput)
		.handler(({ input }) => readProjectAddons(input.projectId, input.environmentId)),
	/** The BYO Helm charts attached to the environment (one chart node each). */
	byoCharts: query
		.input(environmentInput)
		.handler(({ input }) => readProjectByoCharts(input.projectId, input.environmentId)),
	/** The described workloads of the environment's BYO charts. */
	chartWorkloads: query
		.input(environmentInput)
		.handler(({ input }) => readProjectChartWorkloads(input.projectId, input.environmentId)),
	/**
	 * The environment's attached BYO IaC source (`source`, null when none), with the environment it
	 * resolved — so an answer always names whose environment it is, even when there is no source.
	 */
	iacSource: query.input(environmentInput).handler(async ({ input }) => {
		// Authorize BEFORE resolving: the resolution reads the project's environments.
		await authorize("view", { type: "project", id: input.projectId });
		const environmentId = await resolveEnvironment(input.projectId, input.environmentId);
		return { environmentId, source: await getIacSource(input.projectId, environmentId) };
	}),
	/** One page of the environment's jobs, newest first (the Activity card). */
	environmentJobs: query
		.input(
			z.object({
				projectId: z.string().uuid(),
				environmentId: z.string().uuid(),
				...keysetPageInput("uuid"),
			}),
		)
		.handler(({ input }) =>
			readEnvironmentJobs(input.projectId, input.environmentId, {
				cursor: input.cursor,
				limit: input.limit,
			}),
		),
	/** What destroying the environment destroys: its live tenants first, the environment last. */
	destroyTree: query
		.input(environmentInput)
		.handler(({ input }) => readDestroyTree(input.projectId, input.environmentId)),
	/** The capability bag a canvas node's pickers resolve against, for one identity and region. */
	capabilities: query
		.input(
			z.object({
				identityId: z.string().uuid(),
				region: z.string().max(64).nullable(),
			}),
		)
		.handler(({ input }) => readIdentityCapabilities(input.identityId, input.region)),
	/** A cloud identity's live network inventory (networks, subnets, regions). */
	cloudInventory: query
		.input(z.object({ identityId: z.string().uuid() }))
		.handler(({ input }) => getCloudIdentityInventory(input.identityId)),
	/**
	 * Where the project's design lives and, when that is a repository, whether the board is synced
	 * with it and where its change pull request stands (GIT-G7b). Project-scoped, not per environment:
	 * the design file holds every environment.
	 */
	gitBoard: query
		.input(z.object({ projectId: z.string().uuid() }))
		.handler(({ input }) => readGitBoard(input.projectId)),
};
