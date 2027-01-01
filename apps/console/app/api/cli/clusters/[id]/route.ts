// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { authorizeCli } from "@/lib/authz/guard";
import { clusterEnvironmentJoin, clusterRegion } from "@/lib/cli/cluster-placement";
import { cliMayActOnProject } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { type KubeconfigAccess, readKubeconfigAccess } from "@/lib/clusters/kubeconfig-access";
import { readClusterEvidence } from "@/lib/clusters/observed-evidence";
import { clusterVersionFields, clusterVersionView } from "@/lib/clusters/version-readback";
import { displayedK8sVersion } from "@/lib/cloud-providers/hetzner-k8s-pin";
import {
	KUBECONFIG_MISSING_CLUSTER_NOTE,
	type ObservationWire,
	observationWire,
	observeControlPlane,
} from "@/lib/clusters/observed-state";
import { getServiceDb } from "@/lib/db";
import {
	cloudIdentities,
	projectCluster,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import { readGitopsDeployStatus } from "@/lib/gitops/deploy-status";
import {
	cliClusterDetailResponse,
	type clusterGitops,
} from "@/lib/validations/cli-contract";

/**
 * One project cluster (by `project_cluster` id) plus its compact ArgoCD/GitOps posture —
 * the backing route for `alethia cluster get`. GitOps is best-effort: a read failure yields
 * `null` (the CLI renders "unknown") rather than failing the whole request. Wire-locked to
 * `cliClusterDetailResponse`; org-scoped like the list route.
 *
 * `kubeconfig` is `alethia cluster kubeconfig <selector>` plus, on aws/gcp/azure, the cloud-CLI
 * alternative — or a note saying why there is no command (#5250, #5322). It is built by `lib/clusters/kubeconfig-access.ts`, the same
 * module the console's cluster card renders, so the two surfaces cannot disagree.
 */
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;

	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const [row] = await getServiceDb()
			.select({
				id: projectCluster.id,
				cluster_name: projectCluster.cluster_name,
				cluster_version: projectCluster.cluster_version,
				instance_types: projectCluster.instance_types,
				node_min_size: projectCluster.node_min_size,
				node_max_size: projectCluster.node_max_size,
				node_desired_size: projectCluster.node_desired_size,
				status: projectCluster.status,
				status_message: projectCluster.status_message,
				argocd_url: projectCluster.argocd_url,
				estimated_monthly_cost: projectCluster.estimated_monthly_cost,
				created_at: projectCluster.created_at,
				updated_at: projectCluster.updated_at,
				project_name: projects.project_name,
				resource_name: projects.resource_name,
				environment: projectEnvironments.name,
				region: clusterRegion,
				// Internal — used for the gitops read, stripped from the response.
				project_id: projectCluster.project_id,
				environment_id: projectCluster.environment_id,
				// Internal — the fallback cloud for the kubeconfig command when no deploy recorded one.
				// A cluster's own placement wins over the project's (NULL inherits).
				provider: cloudIdentities.provider,
			})
			.from(projectCluster)
			.innerJoin(projects, eq(projectCluster.project_id, projects.id))
			.leftJoin(
				cloudIdentities,
				eq(
					cloudIdentities.id,
					sql`coalesce(${projectCluster.cloud_identity_id}, ${projects.cloud_identity_id})`,
				),
			)
			.leftJoin(projectEnvironments, clusterEnvironmentJoin)
			.where(and(eq(projectCluster.id, id), eq(projectCluster.org_id, actor.orgId)))
			.limit(1);

		// A cluster belongs to a project; a project the caller may not view answers exactly as a
		// cluster that does not exist.
		if (!row || !(await cliMayActOnProject(actor, row.project_id, "view"))) {
			return NextResponse.json({ error: "Cluster not found" }, { status: 404 });
		}

		const { project_id, environment_id, provider, ...clusterRow } = row;
		// The version it runs, filled below from the probes' read-backs when the cluster has an
		// environment to probe (#10669); null otherwise.
		let version: z.infer<typeof cliClusterDetailResponse>["cluster"]["version"] = null;

		// Best-effort GitOps posture — never fail the request on a read error.
		let gitops: z.infer<typeof clusterGitops> | null = null;
		try {
			if (environment_id) {
				const g = await readGitopsDeployStatus(project_id, environment_id);
				const all = [...g.services, ...g.addons, ...g.dataServices];
				gitops = {
					mode: g.mode,
					apps_repo: g.appsRepo,
					revision: g.revision,
					total: all.length,
					synced: all.filter((r) => r.sync === "Synced").length,
					healthy: all.filter((r) => r.health === "Healthy").length,
					status_available: g.statusAvailable,
					last_deploy_failed: g.lastDeployFailed,
					failed_step: g.failedStep,
					failure_message: g.failureMessage,
				};
			}
		} catch {
			gitops = null;
		}

		// Not best-effort, unlike gitops: it is one indexed read in the same database as the row
		// above, and a silently-absent command would read as "this cloud has none".
		const access = await readKubeconfigAccess(getServiceDb(), {
			clusterId: clusterRow.id,
			projectId: project_id,
			environmentId: environment_id,
			clusterName: clusterRow.cluster_name,
			provider,
			region: clusterRow.region,
		});

		// What has been observed of it since its deploy — the cluster card's own answer (#6736). A
		// cluster a drift scan or a probe found deleted gets no command: it would point at nothing.
		let observation: ObservationWire | null = null;
		let kubeconfig: KubeconfigAccess = access;
		if (environment_id) {
			const [env] = await getServiceDb()
				.select({ last_deployed_at: projectEnvironments.last_deployed_at, stage: projectEnvironments.stage })
				.from(projectEnvironments)
				.where(eq(projectEnvironments.id, environment_id))
				.limit(1);
			const evidence = await readClusterEvidence(actor.orgId, [environment_id], { versions: true });
			const observed = observeControlPlane({
				lastDeployedAt: env?.last_deployed_at?.toISOString() ?? null,
				stage: env?.stage ?? null,
				drift: evidence.drift.get(environment_id) ?? null,
				probe: evidence.probes.get(environment_id) ?? null,
				now: new Date(),
			});
			observation = observationWire(observed);
			// The version the cloud reports it runs — the same fields `list_resources kind=cluster` carries.
			version = clusterVersionFields(
				clusterVersionView({
					designedVersion: displayedK8sVersion(provider, clusterRow.cluster_version),
					readbacks: evidence.versions.get(environment_id) ?? { latest: null, lastRead: null },
					now: new Date(),
				}),
			);
			if (observed.kind === "missing") {
				kubeconfig = { command: null, alternative: null, note: KUBECONFIG_MISSING_CLUSTER_NOTE };
			}
		}

		const cluster = { ...clusterRow, environment: clusterRow.environment ?? "development", version };
		return cliJson(cliClusterDetailResponse, { cluster, gitops, kubeconfig, observation });
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
