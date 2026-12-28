// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The default dependencies of the declared reads (lib/ai/mcp/reads.ts): the in-app tools each read's
// contract entry names in `replaces`, run in-process, plus the design, plan-fact and delete-blocker
// reads that have no in-app counterpart. Each in-app tool resolves the caller and checks its own verb;
// so does the delete-blocker read, which is the console dialog's own (lib/rpc/procedures/deletion.ts).

import "server-only";
import { getProjectAsFormData } from "@/app/server/actions/projects";
import { catalogTools, offeredProvisioningClouds } from "@/lib/ai/tools/compose";
import { docsTools } from "@/lib/ai/tools/docs";
import { readTools } from "@/lib/ai/tools/read";
import { scannerTools } from "@/lib/ai/tools/scanner";
import { authorize, authorizeQuiet, currentActor } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { withActorScope } from "@/lib/db";
import { queryAlertsPage, readAlert } from "@/lib/queries/alerts-feed";
import { queryApprovalsPage, readApprovalDetail } from "@/lib/queries/approvals";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { stripDesignCredentials } from "@/lib/cloud-providers/credential-knobs";
import { approvePath, approvePathForOrg, orgSlugOf } from "@/lib/approvals/http";
import { approvalsPath } from "@/lib/approvals/paths";
import { readTrustedSigningKeys } from "@/lib/evidence/trusted-keys";
import { readConnectedAgents } from "@/lib/rpc/procedures/agents";
import { readDeleteBlockers } from "@/lib/rpc/procedures/deletion";
import { readJobConnections, readJobsAttention, readJobsPage, readPlanResult } from "@/lib/rpc/procedures/jobs";
import { JOB_DRIFT_STATUS, type JobListRow } from "@/lib/queries/jobs";
import { readEnvironmentDesignRevision } from "./design-store";
import { runInAppTool } from "./in-app";
import { readPlanFacts } from "./plan-facts";
import { isoOrNull, type ReadDeps } from "./reads";
import { McpToolRefusal } from "./served";

/**
 * `cloud` as a cloud this deployment offers, or an `invalid_input` refusal that lists the ones it
 * does. The in-app catalog tools take only an offered cloud, so the check is made here, where the
 * caller can be told what to pass instead.
 */
export function offeredCloud(cloud: string): CloudProviderSlug {
	const offered = offeredProvisioningClouds();
	const match = offered.find((slug) => slug === cloud);
	if (!match) {
		throw new McpToolRefusal("invalid_input", `Unknown cloud ${cloud}. Pass one of: ${offered.join(", ")}.`);
	}
	return match;
}

/**
 * The design of one environment as `get_resource` answers it: without any credential a component's
 * `provider_config` still stores from before #5565. The write guard lets such a value ride along
 * unchanged, so a design can hold one, but no tool result carries a credential. `apply_design_patch`
 * patches the stored design server-side (lib/ai/mcp/design-deps.ts), so the value is kept on save
 * without ever being shown.
 */
async function readDesignWithoutCredentials(projectId: string, environmentId: string | undefined) {
	const { formData } = await getProjectAsFormData(projectId, environmentId);
	const copy = structuredClone(formData);
	stripDesignCredentials(copy);
	return copy;
}

/** The default read dependencies. */
/** The console path of alert `id` on the Alerts page of the org whose slug is `slug`. */
export function alertPath(slug: string | null, id: string): string {
	const query = `alerts?alert=${encodeURIComponent(id)}`;
	return slug ? `/${slug}/~/${query}` : `/${query}`;
}

/** The jobs list query a `list_resources` job filter names: a project, an environment, drift found. */
function jobsQueryOf(projectId: string | undefined, environmentId: string | undefined, driftFound: boolean | undefined) {
	return {
		projectId,
		...(environmentId === undefined ? {} : { envs: [environmentId] }),
		...(driftFound ? { statuses: [JOB_DRIFT_STATUS] } : {}),
	};
}

/** One jobs-list row as `list_resources` summarises it. */
function jobSummaryOf(j: JobListRow) {
	return {
		id: j.id,
		type: j.job_type,
		status: j.status,
		project: j.project_name,
		project_id: j.project_id,
		environment_id: j.environment_id,
		provider: j.cloud_provider,
		created_at: isoOrNull(j.created_at),
		completed_at: isoOrNull(j.completed_at),
	};
}

export const defaultReadDeps: ReadDeps = {
	listProjects: () => runInAppTool("list_projects", readTools().list_projects, {}),
	// The jobs page's own keyset read: visibility, the project scope and the environment filter in
	// SQL, `limit + 1` rows, never the whole history (lib/queries/jobs.ts).
	listJobsPage: async ({ projectId, environmentId, cursor, limit, driftFound }) => {
		const page = await readJobsPage(jobsQueryOf(projectId, environmentId, driftFound), { cursor, limit });
		return { items: page.rows.map(jobSummaryOf), nextCursor: page.nextCursor };
	},
	// The page's own "Needs attention" group, ranked by its own rule; bounded, so never paged.
	listJobsAttention: async ({ projectId, environmentId, driftFound }) => {
		const group = await readJobsAttention(jobsQueryOf(projectId, environmentId, driftFound));
		return group.map(({ row, attention }) => ({ ...jobSummaryOf(row), attention: attention.kind }));
	},
	// The approvals page's own read (lib/rpc/procedures/approvals.ts `list`): `view` on the org, then
	// the requests of the projects the caller may view, in SQL, one keyset page. The project set is the
	// PDP's answer for the WHOLE actor (`cliViewableProjectIds`), so a connection limited to some
	// projects lists only theirs. Nothing here decides a request.
	listApprovalsPage: async ({ projectId, environmentId, status, cursor, limit }) => {
		const actor = await authorizeQuiet("view", { type: "org" });
		const viewable = await cliViewableProjectIds(actor);
		const projectIds = projectId === undefined ? viewable : viewable.filter((id) => id === projectId);
		const page = await withActorScope(actor, (tx) =>
			queryApprovalsPage(
				tx,
				actor.orgId,
				projectIds,
				{ status, environment: environmentId === undefined ? undefined : [environmentId] },
				{ cursor, limit },
			),
		);
		const slug = page.rows.length ? await orgSlugOf(actor.orgId) : null;
		return {
			items: page.rows.map((row) => ({ ...row, approve_path: slug ? approvalsPath(slug, row.id) : approvePath(row.id) })),
			nextCursor: page.nextCursor,
		};
	},
	getApproval: async (id) => {
		const actor = await authorizeQuiet("view", { type: "org" });
		const projectIds = await cliViewableProjectIds(actor);
		const approval = await withActorScope(actor, (tx) => readApprovalDetail(tx, actor.orgId, projectIds, id));
		return approval ? { ...approval, approve_path: await approvePathForOrg(actor.orgId, approval.id) } : null;
	},
	// The Alerts page's own reads (lib/rpc/procedures/alerts.ts): `view_alerts` on the org, then the
	// org's alerts. Nothing here acknowledges, snoozes or resolves one.
	listAlertsPage: async ({ projectId, environmentId, status, cursor, limit }) => {
		const actor = await authorizeQuiet("view_alerts", { type: "alert" });
		const page = await queryAlertsPage(actor.orgId, { projectId, environmentId, status }, { cursor, limit });
		const slug = page.rows.length ? await orgSlugOf(actor.orgId) : null;
		return {
			items: page.rows.map((row) => ({ ...row, alert_path: alertPath(slug, row.id) })),
			nextCursor: page.nextCursor,
		};
	},
	getAlert: async (id) => {
		const actor = await authorizeQuiet("view_alerts", { type: "alert" });
		const alert = await readAlert(actor.orgId, id);
		return alert ? { ...alert, alert_path: alertPath(await orgSlugOf(actor.orgId), alert.id) } : null;
	},
	listRunners: () => runInAppTool("list_runners", readTools().list_runners, {}),
	listClusters: () => runInAppTool("list_clusters", readTools().list_clusters, {}),
	listConnectors: () => runInAppTool("list_connectors", readTools().list_connectors, {}),
	listCloudIdentities: () => runInAppTool("list_cloud_identities", readTools().list_cloud_identities, {}),
	// The Connectors page's own board read, for the actor this request is bound to.
	listAgentConnections: async () => (await readConnectedAgents(await authorizeQuiet("view", { type: "org" }))).connected,
	getProject: (projectId) => runInAppTool("get_project", readTools().get_project, { projectId }),
	getJob: (jobId) => runInAppTool("get_job", readTools().get_job, { jobId }),
	// The Jobs page's own readers (Details and Approval tabs), under the caller's visibility.
	getJobConnections: (jobId) => readJobConnections(jobId),
	getDrift: (projectId, environmentId) =>
		runInAppTool("get_drift_posture", readTools().get_drift_posture, { projectId, environmentId }),
	getCloudInventory: (cloudIdentityId) =>
		runInAppTool("get_cached_resources", readTools().get_cached_resources, { cloudIdentityId }),
	getScan: (jobId) => runInAppTool("get_scan_result", scannerTools().get_scan_result, { jobId }),
	readDesign: async (projectId, environmentId) => readDesignWithoutCredentials(projectId, environmentId),
	designRevision: async (projectId, environmentId) =>
		readEnvironmentDesignRevision(await currentActor(), projectId, environmentId),
	getPlanResult: (jobId) => runInAppTool("get_plan_result", readTools().get_plan_result, { jobId }),
	planFacts: readPlanFacts,
	jobEvidence: async (jobId) => {
		const job = await readPlanResult(jobId);
		return { job_type: job.job_type, receipt: job.execution_metadata?.verify_receipt ?? null };
	},
	// The CLI route's own gate: `view` on the organization (app/api/cli/signing-keys/route.ts).
	trustedSigningKeys: async () => readTrustedSigningKeys(await authorize("view", { type: "org" })),
	listServices: () => runInAppTool("list_services", catalogTools().list_services, {}),
	listServiceOptions: async (provider) =>
		runInAppTool("list_service_options", catalogTools().list_service_options, { provider: offeredCloud(provider) }),
	cidrForHosts: async ({ hosts, base, cloud }) =>
		runInAppTool("cidr_for_hosts", catalogTools().cidr_for_hosts, {
			hosts,
			base,
			cloud: cloud === undefined ? undefined : offeredCloud(cloud),
		}),
	compareProviders: (scanJobId) =>
		runInAppTool("compare_providers", scannerTools().compare_providers, { jobId: scanJobId }),
	orgUsage: () => runInAppTool("get_org_usage", readTools().get_org_usage, {}),
	aiUsage: () => runInAppTool("get_ai_usage", readTools().get_ai_usage, {}),
	billingSummary: () => runInAppTool("get_billing_summary", readTools().get_billing_summary, {}),
	searchDocs: ({ query, topK }) => runInAppTool("search_docs", docsTools().search_docs, { query, topK }),
	deleteBlockers: readDeleteBlockers,
	consolePath: async (orgId, page) => {
		const slug = await orgSlugOf(orgId);
		if (!slug) return null;
		const org = `/${encodeURIComponent(slug)}/~`;
		switch (page.kind) {
			case "job":
				return `${org}/jobs/${encodeURIComponent(page.id)}`;
			case "evidence":
				return `${org}/evidence`;
			case "connectors":
				return `${org}/connectors`;
		}
	},
};
