// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getPdp } from "@/lib/authz";
import type { Actor, BulkCheck, Decision } from "@/lib/authz/types";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { displayedK8sVersion } from "@/lib/cloud-providers/hetzner-k8s-pin";
import {
	KUBECONFIG_MINT_UNPROVISIONED_REASON,
	MINT_UNPROVISIONED_ENV_STATUSES,
} from "@/lib/clusters/mint-eligibility";
import { type ControlPlaneNodesField, controlPlaneNodesField } from "@/lib/clusters/control-plane-nodes";
import { type KubeconfigAccess, readKubeconfigAccess } from "@/lib/clusters/kubeconfig-access";
import { readClusterEvidence } from "@/lib/clusters/observed-evidence";
import {
	type ControlPlaneObservation,
	KUBECONFIG_MISSING_CLUSTER_NOTE,
	observeControlPlane,
} from "@/lib/clusters/observed-state";
import { type ClusterVersionView, clusterVersionView } from "@/lib/clusters/version-readback";
import { getServiceDb, withActorScope } from "@/lib/db";
import { type ProjectFirstRun, readProjectFirstRun } from "@/lib/onboarding/first-run";
import {
	cloudIdentities,
	jobs,
	projectCaches,
	projectCluster,
	projectDatabases,
	projectDns,
	projectEnvironments,
	projectRepositories,
	projects,
} from "@/lib/db/schema";
import { type AssignedValue, assignmentsForKind } from "@/lib/queries/classification";
import type { NodeSize } from "@/types/jsonb.types";
import { type ClustersPage, queryClustersPage } from "@/lib/queries/clusters";
import { KEYSET_DEFAULT_LIMIT, keysetPageInput } from "@/lib/queries/keyset";
import { managedClusterEnvJoin, managedClusterPredicate } from "@/lib/queries/usage-counts";
import { query } from "@/lib/rpc/base";

/**
 * One cluster under management (lib/queries/usage-counts.ts `managedClusterPredicate`), with its
 * project and the data services of the environment that owns it. One per CLUSTER: a project with a
 * dedicated cluster per environment has one of these per environment.
 */
export interface ClusterData {
	/** The PROJECT's id (the project drilldown filters on it). The cluster's own id is `project_cluster.id`. */
	id: string;
	project_name: string;
	/** The project's URL slug, for links into it; null on a project written before slugs. */
	project_slug: string | null;
	/** projects.resource_name: what the cluster's objects and kubeconfig context are named from;
	 *  null on a project created before it existed (those keep the name-derived context). */
	project_resource_name: string | null;
	region: string;
	/** The id of the environment that owns this cluster — what a missing cluster's actions act on. */
	environment_id: string | null;
	/** The name of the environment that owns this cluster. */
	environment_stage: string;
	/** That environment's provisioning lifecycle (`project_environments.status`). */
	status: string;
	/** When that status was last written (`project_environments.updated_at`) — how long a run has
	 *  been "in flight", so a status nothing has moved for months is not shown as current. */
	status_since: string;
	cloud_identities: { provider: string } | null;
	project_cluster: {
		/** project_cluster row id — the classifiable `project_cluster` resource. */
		id: string;
		/** When the cluster row was created (ISO) — the clusters list's sort key. */
		created_at: string;
		cluster_name: string | null;
		cluster_endpoint: string | null;
		cluster_version: string | null;
		/** The Kubernetes version the DESIGN installs. On Hetzner this is the Talos pin whatever
		 *  `cluster_version` holds, because Hetzner never reads that field (#5366); elsewhere it is
		 *  `cluster_version`. Null when unset. It is what was asked for, not what runs: a surface
		 *  showing the running version reads `version` (#10669) and labels this one as designed. */
		k8s_version: string | null;
		/** What may be claimed about the version the cluster RUNS, from the probes' read-backs
		 *  (lib/clusters/version-readback.ts `clusterVersionView`, #10669). `not_read` carries the
		 *  designed version only as the designed version. */
		version: ClusterVersionView;
		/** The cluster's own control-plane nodes and how many the latest probe found healthy (Hetzner:
		 *  1, or 3 behind an API load balancer, #10725); null on a cloud that runs the control plane or
		 *  before a probe counted them (lib/clusters/control-plane-nodes.ts). */
		control_plane_nodes: ControlPlaneNodesField;
		argocd_url: string | null;
		/** What the last successful deploy recorded (`project_cluster.status`) — never refreshed after. */
		status: string;
		/** What the console has OBSERVED of the control plane since that deploy: a drift scan reporting
		 *  it deleted, a probe that could not reach it, or how fresh the reading behind `status` is
		 *  (lib/clusters/observed-state.ts, #6736). */
		observation: ControlPlaneObservation;
		/** How to get a kubeconfig — `alethia cluster kubeconfig`, and the cloud-CLI alternative where
		 *  there is one — the same object `alethia cluster get` prints (lib/clusters/kubeconfig-access.ts). */
		kubeconfig: KubeconfigAccess;
	};
	project_databases: {
		name: string;
		engine: string | null;
		endpoint: string | null;
		status: string;
	}[];
	project_caches: {
		name: string;
		engine: string | null;
		endpoint: string | null;
		status: string;
	}[];
	project_dns: { domain_name: string | null; enabled: boolean } | null;
	/** The GitOps apps destination repo (#574); null = direct apply (no apps repo wired). */
	apps_destination_repo: string | null;
	/** What the cluster IS, for its record page's Details (clusters design 2026-12-29). */
	facts: ClusterFacts;
}

/**
 * A cluster's own facts, as its record page's Details states them: the node pool as the design holds
 * it, the cloud account it runs in, its monthly estimate, its last deploy and its latest drift scan.
 * Every field is null where nothing is recorded, never a guess.
 */
export interface ClusterFacts {
	/** The node pool's concrete provider SKUs; empty when the pool is sized by capability instead. */
	instance_types: string[];
	/** The pool's cloud-indifferent capability, used when no SKU is pinned. */
	node_size: NodeSize | null;
	/** Desired, minimum and maximum node counts. */
	nodes: { desired: number | null; min: number | null; max: number | null };
	/** Worker-node root disk in GB; null = the cloud template's default. */
	node_disk_size_gb: number | null;
	/** The cluster's own monthly estimate from the last plan (USD), or null. */
	monthly_estimate: number | null;
	/** When the owning environment last deployed successfully (ISO), or null. */
	last_deployed_at: string | null;
	/**
	 * The cloud account the cluster runs in: its name and verified account id. Null when none is
	 * recorded, AND when the caller may not `view` that cloud identity (`readableCloudAccounts`, the
	 * check the Connectors page's account reads use) — project view alone does not reveal the account.
	 * The provider and region stay on the cluster, so a page without the account still says where it runs.
	 */
	account: { name: string; account_id: string | null } | null;
	/** The environment's latest drift scan: when it ran and how many resources it found drifted. */
	drift: { checked_at: string; drifted: number } | null;
}

/** What the Clusters page renders per card: the cluster, plus what the card needs to paint at once. */
export interface ClusterListItem extends ClusterData {
	/** Whether the viewer may download a read-only kubeconfig (`cluster:access_readonly`). A DISPLAY
	 *  decision — the download request re-checks (app/server/actions/kubeconfig-download.ts). */
	can_download_kubeconfig: boolean;
	/** Why a viewer who holds the permission cannot download right now (the mint would refuse), or null. */
	kubeconfig_download_note: string | null;
	/** The classification chips on this cluster (empty without `org:view`). */
	classification: AssignedValue[];
	/** The id of the newest plan, deploy or destroy job of the owning environment that the viewer
	 *  may see, or null — what "Last run failed" links to. */
	last_job_id: string | null;
}

/** One cluster by its own id (`project_cluster.id`), optionally within one project. */
export interface ClusterSelection {
	clusterId: string;
	/** The project a project route lists; the cluster must be one of its clusters. */
	projectId?: string;
}

/**
 * Every cluster under management in the actor's org, newest project first and, within a project,
 * its default environment's cluster first.
 *
 * Authorization: `project:view` (as the project list), then the read runs on the RLS-enforced app
 * role with the actor's own scope (`withActorScope`): clusters are org-shared, so the scope must
 * carry the real org — an owner scope would hide every cluster another member created.
 *
 * The org-wide `project:view` answers for the org, not for any one project: a grant or deny scoped
 * to a single project is part of the answer only when the PDP is asked about that project. So the
 * list also keeps only the clusters of projects the caller may view — the PDP's own deny-aware set
 * (`cliViewableProjectIds`, the set the CLI's `GET /api/cli/clusters` filters on) — as a second
 * predicate on `project_cluster.project_id`, after the org predicate. It narrows within the org; it
 * never widens it. Every console reader of this list (the Clusters page and the project drilldown
 * through `readClusterList`, the agent's `list_clusters` tool and the @-mention picker through
 * `getClusters`) gets the narrowed list, and what a page counts is this list's length, so its count
 * and its rows are one answer.
 *
 * The kubeconfig command per cluster comes from the same builder the CLI route serves; its reads run
 * concurrently inside this transaction rather than one after another per cluster.
 *
 * `only` narrows the read to one cluster IN THE QUERY — its own id, and the project a project route
 * scopes to — after every predicate above, so it can only ever return fewer rows, never other ones.
 * The data services, kubeconfig and evidence reads then run for that one cluster's environment
 * instead of the whole org's.
 */
export async function readClusters(actor: Actor, only?: ClusterSelection): Promise<ClusterData[]> {
	await getPdp().enforce(actor, "view", { type: "project" });
	const viewable = await cliViewableProjectIds(actor);

	return withActorScope(actor, async (tx) => {
		// The cluster's own placement wins over its project's (per-resource cloud placement, #5250 §5).
		const identityId = sql`coalesce(${projectCluster.cloud_identity_id}, ${projects.cloud_identity_id})`;
		const baseRows = await tx
			.select({
				id: projects.id,
				project_name: projects.project_name,
				project_slug: projects.slug,
				project_resource_name: projects.resource_name,
				region: sql<string>`coalesce(${projectCluster.region}, ${projects.region})`,
				environment_stage: projectEnvironments.name,
				environment_status: projectEnvironments.status,
				environment_status_since: projectEnvironments.updated_at,
				environment_tier_stage: projectEnvironments.stage,
				last_deployed_at: projectEnvironments.last_deployed_at,
				provider: cloudIdentities.provider,
				account_identity_id: cloudIdentities.id,
				account_name: cloudIdentities.name,
				account_id: cloudIdentities.verified_account_id,
				instance_types: projectCluster.instance_types,
				node_size: projectCluster.node_size,
				node_desired_size: projectCluster.node_desired_size,
				node_min_size: projectCluster.node_min_size,
				node_max_size: projectCluster.node_max_size,
				node_disk_size_gb: projectCluster.node_disk_size_gb,
				cluster_monthly_cost: projectCluster.estimated_monthly_cost,
				cluster_id: projectCluster.id,
				cluster_created_at: projectCluster.created_at,
				cluster_environment_id: projectCluster.environment_id,
				cluster_name: projectCluster.cluster_name,
				cluster_endpoint: projectCluster.cluster_endpoint,
				cluster_version: projectCluster.cluster_version,
				argocd_url: projectCluster.argocd_url,
				cluster_status: projectCluster.status,
				dns_domain_name: projectDns.domain_name,
				dns_enabled: projectDns.enabled,
				apps_destination_repo: projectRepositories.apps_destination_repo,
			})
			.from(projectCluster)
			.innerJoin(projects, eq(projectCluster.project_id, projects.id))
			.innerJoin(projectEnvironments, managedClusterEnvJoin())
			.leftJoin(cloudIdentities, eq(cloudIdentities.id, identityId))
			.leftJoin(
				projectDns,
				and(
					eq(projectDns.project_id, projectCluster.project_id),
					eq(projectDns.environment_id, projectCluster.environment_id),
				),
			)
			.leftJoin(
				projectRepositories,
				and(
					eq(projectRepositories.project_id, projectCluster.project_id),
					eq(projectRepositories.environment_id, projectCluster.environment_id),
				),
			)
			// The org is the ADDRESS's, on the row's own tenant column — the column the Usage count, the
			// CLI's cluster list and the kubeconfig mint all scope on. RLS alone is wider: its owner arm
			// also admits the caller's personal-scope projects when the address names a team org.
			// Then visibility: only the projects the caller may view (`inArray` over an empty set
			// renders `false`, so a caller who may view no project lists no cluster).
			.where(
				and(
					eq(projectCluster.org_id, actor.orgId),
					inArray(projectCluster.project_id, viewable),
					managedClusterPredicate(),
					only ? eq(projectCluster.id, only.clusterId) : undefined,
					only?.projectId !== undefined ? eq(projectCluster.project_id, only.projectId) : undefined,
				),
			)
			.orderBy(
				desc(projects.created_at),
				desc(projectEnvironments.is_default),
				projectEnvironments.name,
				projectCluster.id,
			);

		if (baseRows.length === 0) return [];

		// Components are environment-scoped: each cluster's data services are its own environment's.
		const envIds = [
			...new Set(baseRows.map((r) => r.cluster_environment_id).filter((x): x is string => Boolean(x))),
		];

		const [dbRows, cacheRows, kubeconfigs] = await Promise.all([
			tx
				.select({
					environment_id: projectDatabases.environment_id,
					name: projectDatabases.name,
					engine: projectDatabases.engine,
					endpoint: projectDatabases.endpoint,
					status: projectDatabases.status,
				})
				.from(projectDatabases)
				.where(inArray(projectDatabases.environment_id, envIds)),
			tx
				.select({
					environment_id: projectCaches.environment_id,
					name: projectCaches.name,
					engine: projectCaches.engine,
					endpoint: projectCaches.endpoint,
					status: projectCaches.status,
				})
				.from(projectCaches)
				.where(inArray(projectCaches.environment_id, envIds)),
			Promise.all(
				baseRows.map((r) =>
					readKubeconfigAccess(tx, {
						clusterId: r.cluster_id,
						projectId: r.id,
						environmentId: r.cluster_environment_id,
						clusterName: r.cluster_name,
						provider: r.provider,
						region: r.region,
					}),
				),
			),
		]);

		// What has been observed since each deploy (#6736) — read after the rows above, scoped to the
		// org and to the environments this caller's list already holds.
		const evidence = await readClusterEvidence(actor.orgId, envIds, { versions: true });
		const now = new Date();
		// The cloud account's name and id are told only to a caller who may view that cloud account.
		const readableAccounts = await readableCloudAccounts(
			actor,
			baseRows.map((r) => r.account_identity_id),
		);

		return baseRows.map((r, i) => {
			const envId = r.cluster_environment_id;
			const drift = envId ? (evidence.drift.get(envId) ?? null) : null;
			const observation = observeControlPlane({
				lastDeployedAt: r.last_deployed_at?.toISOString() ?? null,
				stage: r.environment_tier_stage,
				drift,
				probe: envId ? (evidence.probes.get(envId) ?? null) : null,
				now,
			});
			// A cluster a drift scan reports deleted gets no command: it would point at a cluster —
			// or a resource group — that is gone.
			const kubeconfig: KubeconfigAccess =
				observation.kind === "missing"
					? { command: null, alternative: null, note: KUBECONFIG_MISSING_CLUSTER_NOTE }
					: kubeconfigs[i];
			return {
				id: r.id,
				project_name: r.project_name,
				project_slug: r.project_slug,
				project_resource_name: r.project_resource_name,
				region: r.region,
				environment_id: envId,
				environment_stage: r.environment_stage,
				status: r.environment_status,
				status_since: r.environment_status_since.toISOString(),
				cloud_identities: r.provider ? { provider: r.provider } : null,
				project_cluster: {
					id: r.cluster_id,
					created_at: r.cluster_created_at.toISOString(),
					cluster_name: r.cluster_name,
					cluster_endpoint: r.cluster_endpoint,
					cluster_version: r.cluster_version,
					k8s_version: displayedK8sVersion(r.provider, r.cluster_version),
					argocd_url: r.argocd_url,
					status: r.cluster_status,
					observation,
					kubeconfig,
					version: clusterVersionView({
						designedVersion: displayedK8sVersion(r.provider, r.cluster_version),
						readbacks: (envId ? evidence.versions.get(envId) : undefined) ?? { latest: null, lastRead: null },
						now,
					}),
					control_plane_nodes: controlPlaneNodesField(
						r.provider,
						envId ? (evidence.probes.get(envId)?.controlPlaneNodes ?? null) : null,
						envId ? (evidence.probes.get(envId)?.probedAt ?? null) : null,
					),
				},
				project_databases: dbRows
					.filter((d) => d.environment_id === r.cluster_environment_id)
					.map(({ environment_id: _e, ...db }) => db),
				project_caches: cacheRows
					.filter((c) => c.environment_id === r.cluster_environment_id)
					.map(({ environment_id: _e, ...c }) => c),
				project_dns:
					r.dns_enabled !== null ? { domain_name: r.dns_domain_name, enabled: r.dns_enabled } : null,
				apps_destination_repo: r.apps_destination_repo ?? null,
				facts: {
					instance_types: r.instance_types ?? [],
					node_size: r.node_size ?? null,
					nodes: { desired: r.node_desired_size, min: r.node_min_size, max: r.node_max_size },
					node_disk_size_gb: r.node_disk_size_gb,
					monthly_estimate: r.cluster_monthly_cost,
					last_deployed_at: r.last_deployed_at?.toISOString() ?? null,
					account:
						r.account_name !== null && r.account_identity_id !== null && readableAccounts.has(r.account_identity_id)
							? { name: r.account_name, account_id: r.account_id }
							: null,
					drift: drift ? { checked_at: drift.scannedAt, drifted: drift.details.length } : null,
				},
			};
		});
	});
}

/**
 * The cloud identities `actor` may `view`, of `ids` (duplicates and nulls ignored), in ONE batched,
 * non-recording check (`bulkCheck`). Fail-closed: a failed check reads as none, so the account is
 * left out rather than shown.
 */
async function readableCloudAccounts(actor: Actor, ids: readonly (string | null)[]): Promise<Set<string>> {
	const unique = [...new Set(ids.filter((id): id is string => typeof id === "string"))];
	if (unique.length === 0) return new Set();
	const checks: BulkCheck[] = unique.map((id) => ({ action: "view", resource: { type: "cloud_identity", id } }));
	const decisions = await getPdp()
		.bulkCheck(actor, checks)
		.catch((): Decision[] => []);
	return new Set(unique.filter((_id, i) => decisions[i]?.allowed === true));
}

/**
 * The clusters `actor` holds `cluster:access_readonly` on — the action the download request itself
 * enforces — in ONE batched, non-recording check (`bulkCheck`: `can`, never `enforce`). Fail-closed:
 * a failed check is no download for any cluster. Asked only of clusters with an endpoint, the only
 * ones whose card offers the download.
 */
async function downloadableClusters(actor: Actor, clusters: ClusterData[]): Promise<Set<string>> {
	const ids = clusters.filter((c) => c.project_cluster.cluster_endpoint).map((c) => c.project_cluster.id);
	if (ids.length === 0) return new Set();
	const checks: BulkCheck[] = ids.map((id) => ({ action: "access_readonly", resource: { type: "cluster", id } }));
	const decisions = await getPdp()
		.bulkCheck(actor, checks)
		.catch((): Decision[] => []);
	return new Set(ids.filter((_id, i) => decisions[i]?.allowed === true));
}

/**
 * The classification chips of every cluster, in one batched read. Chips need `org:view`; without it
 * the clusters still render, chipless. It labels exactly the clusters `readClusters` returns, and
 * that list already leaves out the clusters of projects the viewer may not view — the same narrowing
 * the chips' own read (`classification.assignmentsForKind`, lib/rpc/procedures/classification.ts,
 * through `classifiedIdsViewable`) applies — so it asks no second visibility question.
 */
async function clusterChips(actor: Actor, clusters: ClusterData[]): Promise<Map<string, AssignedValue[]>> {
	if (clusters.length === 0) return new Map();
	const decision = await getPdp().can(actor, "view", { type: "org" });
	if (!decision.allowed) return new Map();
	return withActorScope(actor, (tx) =>
		assignmentsForKind(
			tx,
			"project_cluster",
			clusters.map((c) => c.project_cluster.id),
		),
	);
}

/**
 * The newest plan, deploy or destroy job of each cluster's environment, keyed by environment id, in
 * one read on the RLS-enforced app role: a job the viewer may not see is not linked. A failed read
 * is no link for any cluster, never a failed page.
 */
async function lastRunJobs(actor: Actor, clusters: ClusterData[]): Promise<Map<string, string>> {
	const envIds = [...new Set(clusters.map((c) => c.environment_id).filter((x): x is string => Boolean(x)))];
	const byEnv = new Map<string, string>();
	if (envIds.length === 0) return byEnv;
	try {
		// One row per environment: `distinct on` keeps the first of each, and the order makes that
		// the newest.
		const rows = await withActorScope(actor, async (tx) =>
			tx
				.selectDistinctOn([jobs.environment_id], { environment_id: jobs.environment_id, job_id: jobs.id })
				.from(jobs)
				.where(
					and(
						eq(jobs.org_id, actor.orgId),
						inArray(jobs.environment_id, envIds),
						inArray(jobs.job_type, ["PLAN", "DEPLOY", "DESTROY"]),
					),
				)
				.orderBy(jobs.environment_id, desc(jobs.created_at)),
		);
		for (const row of rows) {
			if (row.environment_id) byEnv.set(row.environment_id, row.job_id);
		}
	} catch {
		// No link is the answer; the clusters themselves have been read.
	}
	return byEnv;
}

/**
 * The Clusters page's read: every cluster under management, plus — so a card paints complete with no
 * request of its own (RUBRIC B1) — whether the viewer may download its kubeconfig and its
 * classification chips. With `only`, the same read for that one cluster ({@link readClusters}).
 */
export async function readClusterList(actor: Actor, only?: ClusterSelection): Promise<ClusterListItem[]> {
	const clusters = await readClusters(actor, only);
	const [downloadable, chips, lastJobs] = await Promise.all([
		downloadableClusters(actor, clusters),
		clusterChips(actor, clusters),
		lastRunJobs(actor, clusters),
	]);
	return clusters.map((c) => {
		const permitted = downloadable.has(c.project_cluster.id);
		// The mint refuses an environment with an undeployed plan or a teardown in flight, even over a
		// live cluster; say so to a viewer who could otherwise download, rather than offer a button
		// the request will refuse.
		const refused = MINT_UNPROVISIONED_ENV_STATUSES.has(c.status);
		// A cluster a drift scan reports deleted has nothing to mint for; its kubeconfig note says why.
		const missing = c.project_cluster.observation.kind === "missing";
		return {
			...c,
			can_download_kubeconfig: permitted && !refused && !missing,
			kubeconfig_download_note:
				permitted && refused && !missing ? KUBECONFIG_MINT_UNPROVISIONED_REASON : null,
			classification: chips.get(c.project_cluster.id) ?? [],
			last_job_id: c.environment_id ? (lastJobs.get(c.environment_id) ?? null) : null,
		};
	});
}

const values = z.array(z.string().min(1).max(200)).max(200).optional();

/**
 * The clusters list's query: the route's scope and the bar's filters. Normalized (trimmed, sorted,
 * empty → absent) by the caller, so equal views are one query key.
 */
const clustersListQuery = z.object({
	/** The project a project route lists; absent on the org route. A SCOPE, never a filter. */
	projectId: z.uuid().optional(),
	search: z.string().max(200).optional(),
	clouds: values,
	statuses: values,
	regions: values,
});

/** One keyset page of the clusters list: the query plus the opaque cursor and the page size. */
export const clustersPageInput = clustersListQuery.extend(keysetPageInput());

/** What the clusters list is asked, without the paging fields — the normalized query, and the key. */
export type ClustersListQuery = z.infer<typeof clustersListQuery>;

/** The validated shape of {@link clustersPageInput} (the cursor decoded, the limit defaulted). */
export type ClustersPageInput = z.infer<typeof clustersPageInput>;

/**
 * One keyset page of the clusters list for `input`: the composed universe of
 * {@link readClusterList}, resolved and paged IN MEMORY on the server by `queryClustersPage`
 * (lib/queries/clusters.ts) — the scope on the rows and the facets, the filters on the rows only.
 * A project id of another organization, or of a project the viewer may not see, matches no row of
 * the universe and so lists nothing.
 */
export async function readClustersPage(
	actor: Actor,
	input: ClustersListQuery & Partial<Pick<ClustersPageInput, "cursor" | "limit">> = {},
): Promise<ClustersPage<ClusterListItem>> {
	const { projectId, cursor, limit = KEYSET_DEFAULT_LIMIT, ...filters } = input;
	return queryClustersPage(await readClusterList(actor), filters, { projectId }, { cursor, limit });
}

/** One cluster, by its own id, as the list's drawer shows it — {@link readClusterDetail}'s input. */
const clusterDetailInput = z.object({
	/** The cluster's own id (`project_cluster.id`) — what `?selected=` carries. */
	clusterId: z.uuid(),
	/** The project a project route lists; absent on the org route. A SCOPE, as on the page. */
	projectId: z.uuid().optional(),
});

/**
 * One cluster of the list, by its own id: what the cluster's record page (`/{org}/~/clusters/<id>`)
 * reads, whichever page of the list its row is on. The SAME composed read as the list
 * ({@link readClusterList}: `project:view`, the org predicate, the PDP's per-project visibility),
 * narrowed IN THE QUERY to that cluster — and to `projectId` when a project route scopes it — so it
 * reads one cluster rather than the org's whole list, and can never open a cluster the page itself
 * would not list. Null — not a refusal — for a cluster the actor cannot see, of another project
 * when `projectId` scopes the read, or that no longer exists: the page then 404s, the same answer
 * for each, so an id reveals nothing.
 */
async function readClusterDetail(
	actor: Actor,
	{ clusterId, projectId }: z.infer<typeof clusterDetailInput>,
): Promise<ClusterListItem | null> {
	const [one] = await readClusterList(actor, { clusterId, projectId });
	return one ?? null;
}

/** {@link readProjectFirstRunFor}'s input: the project a project route lists. */
const firstRunInput = z.object({ projectId: z.uuid() });

/**
 * The path-to-a-first-cluster facts of ONE project (lib/onboarding/first-run.ts) — what a project's
 * Clusters page shows while that project has no cluster under management: its preview, its deploy
 * and the environments a first deploy lists. The org route reads the same facts for its focus project
 * through `workspace.setupGuide`, so the two pages and the setup guide share one derivation.
 *
 * `project:view` as the page's own read, and only for a project the PDP lists as viewable in the
 * actor's org: another org's project, or one the actor may not view, answers null — never a refusal,
 * so a project id reveals nothing about whether it exists.
 */
async function readProjectFirstRunFor(
	actor: Actor,
	{ projectId }: z.infer<typeof firstRunInput>,
): Promise<ProjectFirstRun | null> {
	await getPdp().enforce(actor, "view", { type: "project" });
	const viewable = await cliViewableProjectIds(actor);
	if (!viewable.includes(projectId)) return null;
	return readProjectFirstRun(getServiceDb(), actor.orgId, projectId);
}

/**
 * The clusters domain's reads (ADR 0005 D1, #6122), resolved for the actor the entry point bound
 * from the request's ADDRESS — never the session's org. `page` serves `/~/clusters` and a project's
 * Clusters page: the filter standard's server half, scoped by the route. `list` is the whole
 * universe in one answer; no console page reads it since both routes moved to `page`.
 */
export const clustersRouter = {
	list: query.handler(({ context }) => readClusterList(context.actor)),
	page: query
		.input(clustersPageInput)
		.handler(({ context, input }) => readClustersPage(context.actor, input)),
	/** One cluster by id: the record page `/{org}/~/clusters/<id>` reads it, whichever page its row is on. */
	detail: query
		.input(clusterDetailInput)
		.handler(({ context, input }) => readClusterDetail(context.actor, input)),
	/** A project's path to its first cluster, for its Clusters page's empty state. */
	firstRun: query
		.input(firstRunInput)
		.handler(({ context, input }) => readProjectFirstRunFor(context.actor, input)),
};
