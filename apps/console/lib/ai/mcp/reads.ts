// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The declared READ tools (lib/ai/mcp/surface.ts), served under their contract names. Each one
// answers through the in-app tools its contract entry names in `replaces` (lib/ai/mcp/read-deps.ts
// runs them), so a connected agent and the in-app agent read through the same server actions, the
// same PDP verbs and the same secret-free trimming. What this module adds is the contract's shape:
// one tool per question, `kind` selecting the item, money as minor units with a currency, timestamps
// as ISO strings, and an unknown id as a refusal rather than an `{ error }` result.
//
// The reads with no in-app counterpart are the design (with its revision), the plan's counts, digest
// and cost change, and what blocks a delete (the console dialog's own read); read-deps.ts reads
// those directly.

import "server-only";
import type { InferToolOutput } from "ai";
import { z } from "zod";
import type { catalogTools } from "@/lib/ai/tools/compose";
import type { docsTools } from "@/lib/ai/tools/docs";
import type { readTools } from "@/lib/ai/tools/read";
import type { scannerTools } from "@/lib/ai/tools/scanner";
import { ActionRefusal } from "@/lib/actions/result";
import { ForbiddenError } from "@/lib/authz/types";
import { deleteBlockedMessage } from "@/lib/deletion/blockers";
import { blockerWire } from "@/lib/deletion/describe";
import type { PlanIacEngine } from "@/lib/iac-engine/metadata";
import type { AttentionKind } from "@/lib/jobs/attention";
import type { PlanCostUnpricedReason } from "@/types/jsonb.types";
import type { DeleteBlockersView, deleteBlockersInput } from "@/lib/rpc/procedures/deletion";
import { type VouchedKey, verifyReceiptSignature } from "@/lib/evidence/receipt-verify";
import type { SignedReceipt } from "@/types/jsonb.types";
import type { ConnectedAgent } from "@/lib/agents/grants";
import type { AlertRecord } from "@/lib/queries/alerts-feed";
import type { JobRelated } from "@/lib/jobs/related";
import type { JobApproval } from "@/lib/rpc/procedures/jobs";
import type { ApprovalDetail, ApprovalListItem } from "@/lib/queries/approvals";
import { decodeKeysetCursor, type KeysetPosition } from "@/lib/queries/keyset";
import { decodeListCursor, encodeListCursor, seekPage } from "./list-cursor";
import { capList, capObjectLists, jsonBytes, RESULT_FIELD_BYTES } from "./result-cap";
import { type HandledTool, type HandlerContext, McpToolRefusal, served } from "./served";
import { EXTERNAL_TOOLS, type ExternalToolName } from "./surface";

type ReadToolSet = ReturnType<typeof readTools>;
type CatalogToolSet = ReturnType<typeof catalogTools>;
type DocsToolSet = ReturnType<typeof docsTools>;
type ScannerToolSet = ReturnType<typeof scannerTools>;

/** The result of in-app read tool `N`. */
type ReadOut<N extends keyof ReadToolSet> = InferToolOutput<ReadToolSet[N]>;

/** The money shape every declared tool answers amounts in. */
interface Money {
	amount_minor: number;
	currency: string;
}

/** What `get_plan_result` adds to the in-app plan result. */
export interface PlanFacts {
	adds: number | null;
	changes: number | null;
	destroys: number | null;
	plan_sha256: string | null;
	monthly_cost_delta: Money | null;
	/**
	 * Why the plan carries no cost, as the runner recorded it: no pricing key on the runner, a failed
	 * estimate, or no result. Null when the plan was priced or predates the record.
	 */
	cost_unpriced_reason: PlanCostUnpricedReason | null;
	/** The OpenTofu engine the plan asked for, ran and why (IAC-P2f); null when it recorded none. */
	iac_engine: PlanIacEngine | null;
}

/** One job, as `list_resources` lists it. */
export interface JobSummary {
	id: string;
	type: string;
	status: string;
	project: string | null;
	project_id: string | null;
	environment_id: string | null;
	provider: string | null;
	created_at: string | null;
	completed_at: string | null;
	/** Why the job needs attention; set only on the attention list. */
	attention?: AttentionKind;
}

/** One approval request as the approvals page lists it, with the console path where a person decides it. */
export type ApprovalSummary = ApprovalListItem & { approve_path: string };

/** One approval request as the decision sheet reads it, with the same path. */
export type ApprovalRecord = ApprovalDetail & { approve_path: string };

/** One alert, with the console path where a person acknowledges, snoozes or resolves it. */
export type AlertSummary = AlertRecord & { alert_path: string };

/** The alert statuses `filter.status` may name for kind alert. */
const ALERT_STATUSES = ["open", "acknowledged", "snoozed", "resolved"] as const;

/** One of {@link ALERT_STATUSES}. */
type AlertStatusName = (typeof ALERT_STATUSES)[number];

/** Whether `value` is an alert status. */
function isAlertStatus(value: string): value is AlertStatusName {
	return ALERT_STATUSES.some((s) => s === value);
}

/** A console page a capped document points to for the whole of it. */
export type ConsolePage = { kind: "job"; id: string } | { kind: "evidence" } | { kind: "connectors" };

/** A job's evidence receipt as `get_evidence` reads it. */
export interface JobEvidence {
	job_type: string;
	/** The signed receipt the runner stored on the job; null when it carries none. */
	receipt: SignedReceipt | null;
}

/** A delete `list_delete_blockers` asks about, as the console dialog's read takes it. */
export type DeleteBlockersTarget = z.output<typeof deleteBlockersInput>;

/** Everything the reads reach outside themselves: the in-app tools and four direct reads. */
export interface ReadDeps {
	listProjects(): Promise<ReadOut<"list_projects">>;
	/**
	 * One page of the caller's visible jobs, newest first, read in the database with a limit: the jobs
	 * page's own keyset read (`readJobsPage`), narrowed to a project and an environment (both UUIDs).
	 * `nextCursor` is the console keyset cursor of the page after, or null on the last.
	 */
	listJobsPage(query: {
		projectId: string | undefined;
		environmentId: string | undefined;
		cursor: KeysetPosition | undefined;
		limit: number;
		/** Only the drift checks that found drift (the page's `drift` status). */
		driftFound?: boolean;
	}): Promise<{ items: JobSummary[]; nextCursor: string | null }>;
	/**
	 * The jobs that need attention, ranked by the Jobs page's own rule (`queryJobsAttention`), each with
	 * its reason. Bounded by the rule's candidate cap, so never paged.
	 */
	listJobsAttention(query: {
		projectId: string | undefined;
		environmentId: string | undefined;
		driftFound?: boolean;
	}): Promise<JobSummary[]>;
	/**
	 * One page of the approval requests the caller may see, newest first: the approvals page's own
	 * keyset read (`queryApprovalsPage`), over the projects the caller may view, narrowed to a project,
	 * an environment (both UUIDs) and statuses. READ-ONLY: nothing reachable from here decides one.
	 */
	listApprovalsPage(query: {
		projectId: string | undefined;
		environmentId: string | undefined;
		status: string[] | undefined;
		cursor: KeysetPosition | undefined;
		limit: number;
	}): Promise<{ items: ApprovalSummary[]; nextCursor: string | null }>;
	/** Approval request `id` as the decision sheet reads it, or null when the caller cannot see it. */
	getApproval(id: string): Promise<ApprovalRecord | null>;
	/**
	 * One page of the caller's organization's alerts, latest activity first (`queryAlertsPage`),
	 * narrowed to a project, an environment (both UUIDs) and statuses. READ-ONLY: nothing reachable
	 * from here acknowledges, snoozes or resolves one.
	 */
	listAlertsPage(query: {
		projectId: string | undefined;
		environmentId: string | undefined;
		status: AlertStatusName[] | undefined;
		cursor: KeysetPosition | undefined;
		limit: number;
	}): Promise<{ items: AlertSummary[]; nextCursor: string | null }>;
	/** Alert `id` of the caller's organization, or null when it has none by that id. */
	getAlert(id: string): Promise<AlertSummary | null>;
	listRunners(): Promise<ReadOut<"list_runners">>;
	listClusters(): Promise<ReadOut<"list_clusters">>;
	listConnectors(): Promise<ReadOut<"list_connectors">>;
	listCloudIdentities(): Promise<ReadOut<"list_cloud_identities">>;
	/**
	 * The person's live connected-agent grants in the org (`readConnectedAgents`, the Connectors
	 * page's board and `alethia agent connections list`). Read-only: no tool revokes a grant.
	 */
	listAgentConnections(): Promise<ConnectedAgent[]>;
	getProject(projectId: string): Promise<ReadOut<"get_project">>;
	getJob(jobId: string): Promise<ReadOut<"get_job">>;
	/**
	 * What surrounds a job (`readJobConnections`): its related jobs and its approval request. Null when
	 * the job is not visible. Read-only.
	 */
	getJobConnections(jobId: string): Promise<{ related: JobRelated; approval: JobApproval | null } | null>;
	getDrift(projectId: string, environmentId: string | undefined): Promise<ReadOut<"get_drift_posture">>;
	getCloudInventory(cloudIdentityId: string): Promise<ReadOut<"get_cached_resources">>;
	getScan(jobId: string): Promise<InferToolOutput<ScannerToolSet["get_scan_result"]>>;
	/** The design of one environment (the project's own when `environmentId` is undefined). */
	readDesign(projectId: string, environmentId: string | undefined): Promise<unknown>;
	/**
	 * One environment's design revision (the project's default when `environmentId` is undefined):
	 * the id of its latest design-write audit row, or 0 (lib/projects/design-revision.ts).
	 */
	designRevision(projectId: string, environmentId: string | undefined): Promise<number>;
	getPlanResult(jobId: string): Promise<ReadOut<"get_plan_result">>;
	/**
	 * The job's evidence receipt; authorizes the caller to view the job, and refuses one it cannot
	 * see as not found (`readPlanResult`, the read `alethia verify receipt` reaches through the job).
	 */
	jobEvidence(jobId: string): Promise<JobEvidence>;
	/**
	 * The keys the control plane vouches for (lib/evidence/trusted-keys.ts), the set the CLI's
	 * `verify receipt` fetches; throws when the caller may not read it.
	 */
	trustedSigningKeys(): Promise<VouchedKey[]>;
	planFacts(jobId: string): Promise<PlanFacts>;
	listServices(): Promise<InferToolOutput<CatalogToolSet["list_services"]>>;
	/** The chosen cloud's valid values; refuses a cloud this deployment does not offer. */
	listServiceOptions(provider: string): Promise<unknown>;
	cidrForHosts(input: { hosts: number; base?: string; cloud?: string }): Promise<
		InferToolOutput<CatalogToolSet["cidr_for_hosts"]>
	>;
	compareProviders(scanJobId: string): Promise<InferToolOutput<ScannerToolSet["compare_providers"]>>;
	orgUsage(): Promise<ReadOut<"get_org_usage">>;
	aiUsage(): Promise<ReadOut<"get_ai_usage">>;
	billingSummary(): Promise<ReadOut<"get_billing_summary">>;
	searchDocs(input: { query: string; topK?: number }): Promise<InferToolOutput<DocsToolSet["search_docs"]>>;
	/**
	 * What blocks one delete, and what the caller may do about each blocker: the read the console's
	 * delete dialog opens on (`readDeleteBlockers`), which authorizes the target itself.
	 */
	deleteBlockers(target: DeleteBlockersTarget): Promise<DeleteBlockersView>;
	/**
	 * The console path of `page` in organization `orgId`, or null when the organization has no slug
	 * to address it by. Read only when a document was cut, so an answer that fits costs no lookup.
	 */
	consolePath(orgId: string, page: ConsolePage): Promise<string | null>;
}

/** The declared reads this module serves. */
export const READ_TOOL_NAMES = [
	"list_resources",
	"get_resource",
	"get_plan_result",
	"get_evidence",
	"catalog",
	"cidr_for_hosts",
	"compare_providers",
	"get_usage",
	"search_docs",
	"list_delete_blockers",
] as const satisfies readonly ExternalToolName[];

/** One of {@link READ_TOOL_NAMES}. */
export type ReadToolName = (typeof READ_TOOL_NAMES)[number];

/** How many items `list_resources` returns when the caller names no limit. */
const DEFAULT_LIST_LIMIT = 20;

/** A JSON object, the shape the contract declares for documents another module owns. */
const jsonObject = z.record(z.string(), z.json());

/** A JSON array. */
const jsonArray = z.array(z.json());

/**
 * `value` as plain JSON: serialised and parsed back, so dates become ISO strings and nothing that is
 * not data survives, then checked to be an object.
 */
export function toJsonObject(value: unknown): z.output<typeof jsonObject> {
	return jsonObject.parse(JSON.parse(JSON.stringify(value)));
}

/** `value` as a plain JSON array (see {@link toJsonObject}). */
function toJsonArray(value: unknown): z.output<typeof jsonArray> {
	return jsonArray.parse(JSON.parse(JSON.stringify(value ?? [])));
}

/** A timestamp as an ISO string, or null. */
export function isoOrNull(value: Date | string | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	return typeof value === "string" ? value : value.toISOString();
}

/** A US-dollar amount in major units as minor units. */
function usdMinor(major: number): Money {
	return { amount_minor: Math.round(major * 100), currency: "USD" };
}

/** The refusal a cursor that was not minted for this list answers with. */
function badCursor(): McpToolRefusal {
	return new McpToolRefusal("invalid_input", "cursor must be the next_cursor a previous call returned for the same kind.");
}

/** The refusal a cursor whose item has left the list answers with. */
function staleCursor(): McpToolRefusal {
	return new McpToolRefusal(
		"invalid_input",
		"That cursor names an item that is no longer in this list. Read the list again from the first page.",
	);
}

/** How a verify report's controls are ordered before a cut: failing first, then warning, then the rest. */
const CONTROL_RANK: Readonly<Record<string, number>> = { fail: 0, warn: 1 };

/** True for a JSON object. */
function isJsonRecord(value: unknown): value is Record<string, z.output<ReturnType<typeof z.json>>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A verify report cut to {@link RESULT_FIELD_BYTES}. Only when it is over the cap are its controls
 * reordered, failing first, so the controls a cut keeps are the ones a reader needs before an apply;
 * a report that fits is answered exactly as stored. The summary is kept whole either way.
 */
export function capVerifyReport(report: z.output<typeof jsonObject>): { doc: z.output<typeof jsonObject>; omitted: number } {
	if (jsonBytes(report) <= RESULT_FIELD_BYTES) return { doc: report, omitted: 0 };
	const controls = report.controls;
	if (!Array.isArray(controls)) return capObjectLists(report);
	const rank = (control: unknown) =>
		isJsonRecord(control) && typeof control.status === "string" ? (CONTROL_RANK[control.status] ?? 2) : 2;
	const ordered = controls.map((control, i) => ({ control, i })).sort((a, b) => rank(a.control) - rank(b.control) || a.i - b.i);
	return capObjectLists({ ...report, controls: ordered.map(({ control }) => control) });
}

/** The absolute console URL of `target`, or null. */
async function consoleUrl(deps: ReadDeps, ctx: HandlerContext, target: ConsolePage): Promise<string | null> {
	const path = await deps.consolePath(ctx.actor.orgId, target);
	return path === null ? null : new URL(path, ctx.appOrigin).toString();
}

/** What to do about a scan `compare_providers` cannot price, by the in-app tool's reason. */
const NO_COMPARISON_STEP = {
	scan_not_ready: "Call wait_for_job with the scan's job id, then call compare_providers again.",
	scan_failed: "Call scan_repo again with a new idempotency_key.",
	cloud_account_required:
		"Do not wait or retry. Ask the user to connect a cloud account in the console, then call compare_providers again; the scan does not have to run again.",
} as const;

/** The refusal an id that does not resolve answers with. */
function notFound(what: string): McpToolRefusal {
	return new McpToolRefusal("not_found", `No ${what} with that id is visible to this connection.`);
}

/** What each delete is about, in a not-found refusal. */
const DELETE_TARGET_NOUN = {
	project: "project",
	environment: "environment",
	organization: "organization",
	cloud_account: "cloud account",
} as const;

/** A UUID, the shape every id `list_delete_blockers` takes. */
const uuid = z.uuid();

/** `list_delete_blockers`' input as the dialog's read takes it; refuses an id the kind needs and lacks. */
function deleteBlockersTarget(input: z.output<(typeof EXTERNAL_TOOLS)["list_delete_blockers"]["inputSchema"]>): DeleteBlockersTarget {
	const noun = DELETE_TARGET_NOUN[input.kind];
	const id = (value: string | undefined, field: string): string => {
		if (value === undefined) throw new McpToolRefusal("invalid_input", `kind ${input.kind} needs ${field}.`);
		// An id that is not a UUID names nothing, exactly like one that names another organization's.
		if (!uuid.safeParse(value).success) throw notFound(noun);
		return value;
	};
	switch (input.kind) {
		case "project":
			return { kind: "project", projectId: id(input.project_id, "project_id") };
		case "environment":
			return {
				kind: "environment",
				projectId: id(input.project_id, "project_id"),
				environmentId: id(input.environment_id, "environment_id"),
			};
		case "organization":
			return { kind: "organization" };
		case "cloud_account":
			return { kind: "cloud_account", cloudIdentityId: id(input.cloud_identity_id, "cloud_identity_id") };
	}
}

/** An approval request under the contract's names, with the absolute page where a person decides it. */
function approvalSummary(a: ApprovalSummary, ctx: HandlerContext) {
	return {
		id: a.id,
		status: a.status,
		operation: a.operation,
		project_id: a.project_id,
		project: a.project_name,
		environment_id: a.environment_id,
		environment: a.environment_name,
		plan_job_id: a.plan_job_id,
		digest_prefix: a.digest_prefix,
		requested_by: a.requester_name,
		requested_through: a.requester_credential,
		requested_through_name: a.requester_credential_name,
		created_at: a.created_at,
		expires_at: a.expires_at,
		decided_at: a.decided_at,
		decided_by: a.approver_name,
		consumed_job_id: a.consumed_job_id,
		approve_url: new URL(a.approve_path, ctx.appOrigin).toString(),
	};
}

/** An alert under the contract's names, with the absolute console page where a person acts on it. */
function alertSummary(a: AlertSummary, ctx: HandlerContext) {
	return {
		id: a.id,
		signal: a.signal,
		title: a.title,
		severity: a.severity,
		status: a.status,
		subject: a.subjectKey,
		events: a.events,
		project_id: a.projectId,
		project: a.projectName,
		environment_id: a.environmentId,
		environment: a.environmentName,
		first_at: a.firstAt,
		last_at: a.lastAt,
		acknowledged_at: a.acknowledgedAt,
		snoozed_until: a.snoozedUntil,
		resolved_at: a.resolvedAt,
		resolved_reason: a.resolvedReason,
		console_url: new URL(a.alert_path, ctx.appOrigin).toString(),
	};
}

/** The declared read handlers, over `deps`. */
export function createReadHandlers(deps: ReadDeps): Record<ReadToolName, HandledTool> {
	return {
		list_resources: served(EXTERNAL_TOOLS.list_resources, async ({ kind, cursor, filter }, ctx) => {
			const projectId = filter?.project_id;
			const limit = filter?.limit ?? DEFAULT_LIST_LIMIT;
			const position = cursor === undefined ? undefined : (decodeListCursor(cursor, kind) ?? undefined);
			if (cursor !== undefined && position === undefined) throw badCursor();
			/** One page of a list read whole, in its own order, keyed by `keyOf`. */
			const pageOf = <T>(items: readonly T[], keyOf: (item: T) => string) => {
				const cut = seekPage(kind, items, keyOf, position, limit);
				if ("stale" in cut) throw staleCursor();
				return { items: cut.items, truncated: cut.next !== null, next_cursor: cut.next };
			};
			switch (kind) {
				case "project": {
					const { projects } = await deps.listProjects();
					return { kind, ...pageOf(projects.filter((p) => !projectId || p.id === projectId), (p) => p.id) };
				}
				case "job": {
					const environmentId = filter?.environment_id;
					// An id that is not a UUID names no project or environment: no job matches it.
					if ((projectId && !uuid.safeParse(projectId).success) || (environmentId && !uuid.safeParse(environmentId).success)) {
						return { kind, items: [], truncated: false, next_cursor: null };
					}
					const driftFound = filter?.drift_found === true;
					if (filter?.needs_attention === true) {
						// One bounded group, so a cursor names nothing in it.
						if (cursor !== undefined) throw badCursor();
						const items = await deps.listJobsAttention({ projectId, environmentId, driftFound });
						return { kind, items: items.map(({ project_id: _projectId, ...job }) => job), truncated: false, next_cursor: null };
					}
					let after: KeysetPosition | undefined;
					if (position !== undefined) {
						after = decodeKeysetCursor(position, "uuid") ?? undefined;
						if (after === undefined) throw badCursor();
					}
					// Paged in the database, newest first: only this page's rows are read.
					const page = await deps.listJobsPage({ projectId, environmentId, cursor: after, limit, driftFound });
					const next = page.nextCursor === null ? null : encodeListCursor(kind, page.nextCursor);
					return {
						kind,
						items: page.items.map(({ project_id: _projectId, ...job }) => job),
						truncated: next !== null,
						next_cursor: next,
					};
				}
				case "approval": {
					const environmentId = filter?.environment_id;
					// An id that is not a UUID names no project or environment: no request matches it.
					if ((projectId && !uuid.safeParse(projectId).success) || (environmentId && !uuid.safeParse(environmentId).success)) {
						return { kind, items: [], truncated: false, next_cursor: null };
					}
					let after: KeysetPosition | undefined;
					if (position !== undefined) {
						after = decodeKeysetCursor(position, "uuid") ?? undefined;
						if (after === undefined) throw badCursor();
					}
					// The approvals page's own read, paged in the database, newest first.
					const page = await deps.listApprovalsPage({
						projectId,
						environmentId,
						status: filter?.status,
						cursor: after,
						limit,
					});
					const next = page.nextCursor === null ? null : encodeListCursor(kind, page.nextCursor);
					return {
						kind,
						items: page.items.map((a) => approvalSummary(a, ctx)),
						truncated: next !== null,
						next_cursor: next,
					};
				}
				case "alert": {
					const environmentId = filter?.environment_id;
					// A status that is not an alert status (an approval's) matches no alert.
					const status = filter?.status?.filter(isAlertStatus);
					const unmatched = filter?.status !== undefined && status?.length === 0;
					// An id that is not a UUID names no project or environment: no alert matches it.
					if (
						unmatched ||
						(projectId && !uuid.safeParse(projectId).success) ||
						(environmentId && !uuid.safeParse(environmentId).success)
					) {
						return { kind, items: [], truncated: false, next_cursor: null };
					}
					let after: KeysetPosition | undefined;
					if (position !== undefined) {
						after = decodeKeysetCursor(position, "uuid") ?? undefined;
						if (after === undefined) throw badCursor();
					}
					const page = await deps.listAlertsPage({ projectId, environmentId, status, cursor: after, limit });
					const next = page.nextCursor === null ? null : encodeListCursor(kind, page.nextCursor);
					return {
						kind,
						items: page.items.map((a) => alertSummary(a, ctx)),
						truncated: next !== null,
						next_cursor: next,
					};
				}
				case "runner": {
					const { runners } = await deps.listRunners();
					return { kind, ...pageOf(runners, (r) => r.id) };
				}
				case "cluster": {
					const { clusters } = await deps.listClusters();
					return { kind, ...pageOf(clusters.filter((c) => !projectId || c.project_id === projectId), (c) => c.id) };
				}
				case "connector": {
					const { connectors } = await deps.listConnectors();
					return {
						kind,
						...pageOf(
							connectors.map((c) => ({ ...c, token_health: c.token_health ?? null, health: c.health ?? null })),
							(c) => c.slug,
						),
					};
				}
				case "agent_connection": {
					// A person's connected agents are the person's, not the organization's: a service token,
					// which acts for the organization, is refused, as `alethia agent connections list` is.
					if (ctx.actor.credential === "service_token") {
						throw new McpToolRefusal("forbidden", "Connected agents belong to a person; a service token cannot list them.");
					}
					const grants = await deps.listAgentConnections();
					return {
						kind,
						...pageOf(
							grants.map((g) => ({
								id: g.grantId,
								client_id: g.clientId,
								name: g.identity.name,
								verified: g.verified,
								scopes: [...g.scopes],
								project_ids: g.projectIds,
								connected_at: g.connectedAt,
								current: ctx.actor.credential === "agent_oauth" && ctx.actor.credentialRef === g.clientId,
							})),
							(g) => g.id,
						),
					};
				}
				case "cloud_identity": {
					const { identities } = await deps.listCloudIdentities();
					return {
						kind,
						...pageOf(
							identities.map((i) => ({
								id: i.id,
								name: i.name,
								display_id: i.displayId ?? null,
								provider: i.provider,
							})),
							(i) => i.id,
						),
					};
				}
			}
		}),

		get_resource: served(EXTERNAL_TOOLS.get_resource, async ({ kind, id, environment_id: environmentId }, ctx) => {
			switch (kind) {
				case "project": {
					const project = await deps.getProject(id);
					return { kind, resource: { ...project, components: toJsonObject(project.components) } };
				}
				case "design": {
					// The design read authorizes the caller first; the revision is read only after it.
					const design = await deps.readDesign(id, environmentId);
					const revision = await deps.designRevision(id, environmentId);
					return {
						kind,
						resource: {
							project_id: id,
							environment_id: environmentId ?? null,
							revision,
							design: toJsonObject(design),
						},
					};
				}
				case "job": {
					const job = await deps.getJob(id);
					// The in-app read answers a missing job with `{ error }` alone; a found job has an id.
					if (job.id === undefined) throw notFound("job");
					const connections = await deps.getJobConnections(id);
					return {
						kind,
						resource: {
							...job,
							created_at: isoOrNull(job.created_at),
							completed_at: isoOrNull(job.completed_at),
							...(connections === null ? {} : { related: connections.related, approval: connections.approval }),
						},
					};
				}
				case "drift": {
					const drift = await deps.getDrift(id, environmentId);
					if (drift.status === "no_data") {
						return {
							kind,
							resource: {
								has_data: false,
								in_sync: null,
								drifted: [],
								scanned_at: null,
								truncated: false,
								omitted: 0,
								console_url: null,
							},
						};
					}
					const drifted = capList(toJsonArray(drift.drifted));
					return {
						kind,
						resource: {
							has_data: true,
							in_sync: drift.in_sync ?? null,
							drifted: drifted.items,
							scanned_at: isoOrNull(drift.scanned_at),
							truncated: drifted.omitted > 0,
							omitted: drifted.omitted,
							console_url: drifted.omitted > 0 ? await consoleUrl(deps, ctx, { kind: "evidence" }) : null,
						},
					};
				}
				case "cloud_inventory": {
					const inventory = capObjectLists(toJsonObject(await deps.getCloudInventory(id)));
					return {
						kind,
						resource: {
							cloud_identity_id: id,
							inventory: inventory.doc,
							truncated: inventory.omitted > 0,
							omitted: inventory.omitted,
							console_url: inventory.omitted > 0 ? await consoleUrl(deps, ctx, { kind: "connectors" }) : null,
						},
					};
				}
				case "approval": {
					// An id that is not a UUID names no request, exactly like another organization's.
					if (!uuid.safeParse(id).success) throw notFound("approval request");
					const approval = await deps.getApproval(id);
					if (!approval) throw notFound("approval request");
					return {
						kind,
						resource: {
							...approvalSummary(approval, ctx),
							note: approval.note,
							decision_reason: approval.decision_reason,
						},
					};
				}
				case "alert": {
					// An id that is not a UUID names no alert, exactly like another organization's.
					if (!uuid.safeParse(id).success) throw notFound("alert");
					const alert = await deps.getAlert(id);
					if (!alert) throw notFound("alert");
					return { kind, resource: { ...alertSummary(alert, ctx), summary: alert.summary } };
				}
				case "scan": {
					const scan = await deps.getScan(id);
					if (scan.status === "NOT_FOUND") throw notFound("scan");
					if (scan.status !== "ready") {
						return { kind, resource: { scan_status: scan.status.toLowerCase(), stack: null, proposed: null } };
					}
					return {
						kind,
						resource: {
							scan_status: scan.status,
							stack: toJsonObject(scan.stack),
							proposed: toJsonObject(scan.proposed),
						},
					};
				}
			}
		}),

		get_plan_result: served(EXTERNAL_TOOLS.get_plan_result, async ({ job_id: jobId }, ctx) => {
			// The in-app read authorizes the caller for the job; the facts are read only after it.
			const result = await deps.getPlanResult(jobId);
			const facts = await deps.planFacts(jobId);
			const report = result.verify_result ? capVerifyReport(toJsonObject(result.verify_result)) : null;
			const omitted = report?.omitted ?? 0;
			return {
				job_id: jobId,
				status: result.status,
				error: result.error,
				...facts,
				verify_verdict: result.verify_verdict,
				verify_result: report?.doc ?? null,
				verify_result_truncated: omitted > 0,
				verify_result_omitted: omitted,
				console_url: omitted > 0 ? await consoleUrl(deps, ctx, { kind: "job", id: jobId }) : null,
				output_keys: result.output_keys,
			};
		}),

		get_evidence: served(EXTERNAL_TOOLS.get_evidence, async ({ job_id: jobId }) => {
			// An id that is not a UUID names no job, exactly like another organization's.
			if (!uuid.safeParse(jobId).success) throw notFound("job");
			let evidence: JobEvidence;
			try {
				// Authorizes the caller for the job before anything about it is read.
				evidence = await deps.jobEvidence(jobId);
			} catch (err) {
				if (err instanceof ActionRefusal && err.kind === "not-found") throw notFound("job");
				throw err;
			}
			const { receipt } = evidence;
			if (!receipt) {
				return {
					job_id: jobId,
					job_type: evidence.job_type,
					has_receipt: false,
					verdict: null,
					plan_sha256: null,
					signature: null,
					ok: false,
					receipt: null,
				};
			}
			// A set the caller cannot read is not a refusal of the tool: the verdict degrades to `self`
			// and says why, as `alethia verify receipt` does when the set is unavailable.
			const trusted = await deps.trustedSigningKeys().catch((err: unknown) =>
				err instanceof Error ? err : new Error("the trusted-key set could not be read"),
			);
			const { ok, ...signature } = verifyReceiptSignature(receipt, trusted);
			return {
				job_id: jobId,
				job_type: evidence.job_type,
				has_receipt: true,
				verdict: receipt.receipt.verdict ?? null,
				plan_sha256: receipt.receipt.plan_sha256 ?? null,
				signature,
				ok,
				receipt: toJsonObject(receipt),
			};
		}),

		catalog: served(EXTERNAL_TOOLS.catalog, async ({ provider }) => {
			const { services } = await deps.listServices();
			const options = provider === undefined ? null : toJsonObject(await deps.listServiceOptions(provider));
			return {
				services: services.map((s) => ({
					kind: s.kind,
					label: s.label,
					classification: s.classification,
					service_names: s.serviceNames,
					deployment: s.deployment,
					unsupported_on: s.unsupportedOn,
				})),
				options,
			};
		}),

		cidr_for_hosts: served(EXTERNAL_TOOLS.cidr_for_hosts, async ({ hosts, base, cloud }) => {
			const cidr = await deps.cidrForHosts({ hosts, base, cloud });
			return {
				cidr: cidr.cidr,
				prefix: cidr.prefix,
				total_addresses: cidr.totalAddresses,
				usable_hosts: cidr.usableHosts,
				cloud: cloud ?? null,
			};
		}),

		compare_providers: served(EXTERNAL_TOOLS.compare_providers, async ({ scan_job_id: scanJobId }) => {
			const compared = await deps.compareProviders(scanJobId);
			if (compared.costs === undefined) {
				if (compared.reason === "scan_not_found") throw notFound("scan");
				throw new McpToolRefusal(compared.reason, compared.error, { nextStep: NO_COMPARISON_STEP[compared.reason] });
			}
			return {
				costs: compared.costs.map((c) => ({
					provider: c.provider,
					region: c.region ?? null,
					monthly: usdMinor(c.monthly),
				})),
				not_estimated: compared.not_estimated,
			};
		}),

		get_usage: served(EXTERNAL_TOOLS.get_usage, async ({ kind }) => {
			switch (kind) {
				case "runner_minutes": {
					const u = await deps.orgUsage();
					return {
						kind,
						usage: {
							plan: u.plan,
							used_minutes: u.used_minutes,
							included_minutes: u.included_minutes,
							overage_minutes: u.overage_minutes,
							// In the org's billing currency (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere).
							overage_cost: { amount_minor: u.overage_cost_minor, currency: u.overage_currency.toUpperCase() },
							running_jobs: u.running_jobs,
							max_concurrent_jobs: u.max_concurrent_jobs,
							period_start: isoOrNull(u.period_start),
							period_end: isoOrNull(u.period_end),
						},
					};
				}
				case "ai": {
					const a = await deps.aiUsage();
					return {
						kind,
						usage: {
							...a,
							session_reset_at: isoOrNull(a.session_reset_at),
							weekly_reset_at: isoOrNull(a.weekly_reset_at),
						},
					};
				}
				case "billing": {
					const b = await deps.billingSummary();
					return {
						kind,
						usage: {
							hosted: b.hosted,
							has_org: b.has_org,
							plan: b.plan,
							status: b.status,
							state: b.state,
							seats: b.seats,
							member_count: b.member_count,
							unit_amount:
								b.unit_amount !== null && b.currency !== null
									? { amount_minor: b.unit_amount, currency: b.currency }
									: null,
							cancel_at_period_end: b.cancel_at_period_end,
							current_period_end: isoOrNull(b.current_period_end),
						},
					};
				}
			}
		}),

		search_docs: served(EXTERNAL_TOOLS.search_docs, async ({ query, top_k: topK }) => deps.searchDocs({ query, topK })),

		list_delete_blockers: served(EXTERNAL_TOOLS.list_delete_blockers, async (input) => {
			let view: DeleteBlockersView;
			try {
				view = await deps.deleteBlockers(deleteBlockersTarget(input));
			} catch (err) {
				// Another organization's project or account reads exactly like one that does not exist.
				if (err instanceof ActionRefusal && err.kind === "not-found") {
					throw input.kind === "organization"
						? new McpToolRefusal("not_found", err.message)
						: notFound(DELETE_TARGET_NOUN[input.kind]);
				}
				if (err instanceof ForbiddenError) {
					throw new McpToolRefusal("forbidden", `Reading what blocks this delete needs permission to view the ${DELETE_TARGET_NOUN[input.kind]}.`);
				}
				throw err;
			}
			return {
				kind: input.kind,
				subject_id: view.subjectId,
				blocked: view.blockers.length > 0,
				message: view.blockers.length > 0 ? deleteBlockedMessage(input.kind, view.blockers) : null,
				blockers: view.blockers.map((b) => {
					const may = b.kind === "environment" ? (view.may[b.projectId] ?? { destroy: false, release: false }) : null;
					return { ...blockerWire(b), may_destroy: may?.destroy ?? null, may_release: may?.release ?? null };
				}),
			};
		}),
	};
}
