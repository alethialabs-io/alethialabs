// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers behind the declared external tools (lib/ai/mcp/surface.ts) that the MCP server serves
// under their own names: the operations a connected agent runs — scan, plan, apply, destroy — the job
// tools it follows them with, and feedback. The reads live in lib/ai/mcp/reads.ts and the design
// tools in lib/ai/mcp/design.ts; HANDLED_TOOL_NAMES below names all three modules' tools.
//
// HOW AN APPLY OR A DESTROY RUNS. `request_apply` / `request_destroy` are the only tools that can
// lead to a DEPLOY or a DESTROY, and they lead to one only through a person:
//
//   1. The first call records a pending approval (lib/approvals/request.ts) bound to the plan, its
//      digest, the environment and this exact credential, and returns `pending` with the console link.
//      Nothing is queued.
//   2. A person opens the link in the console and approves (lib/approvals/decide.ts). No tool and no
//      token can do this step: deciding needs a console browser session.
//   3. The agent calls the same tool again for the same plan (or environment). Only now, and only
//      because its OWN approval of that SAME plan reads `approved`, the job is queued through the
//      ordinary server action, which hands the approval to `requireApplyAuthorization`. The queue gate
//      re-checks everything (credential, org, project, environment, operation, digest, still current)
//      and consumes the approval with a compare-and-set, so one approval queues one job once.
//   4. Any later call for that plan returns the job the approval started, and queues nothing.
//
// So text an agent reads from a tool result, a log or a repository can make it call a write tool,
// and the most that call produces is a pending request a person still has to approve.

import "server-only";
import { z } from "zod";
import { destroyProject, planProject, provisionProject } from "@/app/server/actions/projects";
import { cancelJob } from "@/app/server/actions/jobs";
import { scanRepo } from "@/app/server/actions/scanner";
import type { ActionResult } from "@/lib/actions/result";
import { approvePathForOrg } from "@/lib/approvals/http";
import type { ApprovalView } from "@/lib/approvals/read";
import type { ApplyOperation } from "@/lib/approvals/types";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { AiBudgetError } from "@/lib/billing/ai-guard";
import { isEnumMember } from "@/lib/coerce";
import type { ProjectDeleteCall, ProjectDeleteRequestOutcome } from "@/lib/deletion/project-delete-request";
import type { ReleaseCall, ReleaseOutcome } from "@/lib/deletion/release-request";
import { readJobStatus } from "@/lib/rpc/procedures/jobs";
import { destroyPlanFor, findOwnApproval, readOwnOrgApproval, requestOwnApproval } from "./approval-store";
import { budgetRefusal } from "./budget-refusal";
import { readJobLogPage, type JobLogPage } from "./job-logs";
import { type CloudAccountState, type JobProgress, readCloudAccountState, readJobProgress } from "./domains/core/facts";
import { approvalStage, jobStage } from "./domains/core/stage";
import { DESIGN_TOOL_NAMES } from "./design";
import { createHandoffHandlers, HANDOFF_TOOL_NAMES } from "./domains/handoff/handlers";
import { createProjectsHandlers, PROJECTS_TOOL_NAMES } from "./domains/projects/handlers";
import { createEnvironmentsHandlers, ENVIRONMENTS_TOOL_NAMES } from "./domains/environments/handlers";
import { createDeploymentsHandlers, DEPLOYMENTS_TOOL_NAMES } from "./domains/deployments/handlers";
import { createLogsHandlers, LOGS_TOOL_NAMES } from "./domains/logs/handlers";
import { createMetricsHandlers, METRICS_TOOL_NAMES } from "./domains/metrics/handlers";
import { createActivityHandlers, ACTIVITY_TOOL_NAMES } from "./domains/activity/handlers";
import { createUpgradesHandlers, UPGRADES_TOOL_NAMES } from "./domains/upgrades/handlers";
import { createBackupsHandlers, BACKUPS_TOOL_NAMES } from "./domains/backups/handlers";
import { createDriftHandlers, DRIFT_TOOL_NAMES } from "./domains/drift/handlers";
import { ACCESS_TOOL_NAMES } from "./identity";
import { PROPOSAL_TOOL_NAMES } from "./proposals";
import { type FeedbackSubmission, sendAgentFeedback } from "./feedback";
import { READ_TOOL_NAMES } from "./reads";
import { type HandledTool, type HandlerContext, McpToolRefusal, served } from "./served";
import { EXTERNAL_TOOLS, type ExternalToolName } from "./surface";

/** Everything the handlers reach outside themselves, so tests can stand each one in. */
export interface HandlerDeps {
	queuePlan(input: { projectId: string; environmentId: string; key: string; destroy: boolean }): Promise<{ jobId: string }>;
	queueDeploy(input: {
		projectId: string;
		environmentId: string;
		planJobId: string;
		approvalId: string;
	}): Promise<{ jobId: string }>;
	queueDestroy(input: { projectId: string; environmentId: string; approvalId: string }): Promise<{ jobId: string }>;
	findOwnApproval(actor: Actor, planJobId: string, operation: ApplyOperation): Promise<ApprovalView | null>;
	requestApproval(
		actor: Actor,
		input: { planJobId: string; operation: ApplyOperation; reason?: string | null },
	): Promise<ApprovalView>;
	readApproval(actor: Actor, approvalId: string): Promise<ApprovalView>;
	/**
	 * The console path a person opens to decide approval `approvalId` in org `orgId`: the org's
	 * approvals list with its decision sheet open, or the legacy `/approvals/<id>` (which redirects)
	 * when the org has no slug. The same path the approvals API answers as `approve_path`.
	 */
	approvePath(orgId: string, approvalId: string): Promise<string>;
	destroyPlanFor(actor: Actor, projectId: string, environmentId: string): Promise<string>;
	jobStatus(jobId: string): Promise<{ status: string; error_message: string | null }>;
	/** Where a job stands: its status, when it was queued and started, and the runner's last phase. */
	jobProgress(jobId: string): Promise<JobProgress>;
	/**
	 * What a project's cloud account says about a refused plan (domains/core/facts.ts). Read only after
	 * the plan was refused, to name the refusal from the record.
	 */
	cloudAccountState(actor: Actor, projectId: string): Promise<CloudAccountState>;
	jobLogPage(jobId: string, afterId: number, limit: number): Promise<JobLogPage>;
	cancelJob(jobId: string): Promise<ActionResult<null>>;
	/**
	 * Releases an environment, or records (or returns) the caller's pending release approval: the one
	 * release path every caller outside the console shares (lib/deletion/release-request.ts).
	 */
	requestRelease(actor: Actor, call: ReleaseCall): Promise<ReleaseOutcome>;
	/**
	 * Deletes a project, or records (or returns) the caller's pending project-delete approval: the one
	 * project-delete path every caller outside the console shares (lib/deletion/project-delete-request.ts).
	 */
	requestProjectDelete(actor: Actor, call: ProjectDeleteCall): Promise<ProjectDeleteRequestOutcome>;
	/** Queues a repository scan; a repeated `key` returns the first scan's job. */
	queueScan(input: { repo: string; key: string }): Promise<{ jobId: string }>;
	/** Hands feedback to the vendor inbox; false when this deployment has none. */
	sendFeedback(actor: Actor, submission: FeedbackSubmission): Promise<boolean>;
	sleep(ms: number): Promise<void>;
	now(): number;
}

/** The statuses after which a job changes no more. */
const FINISHED_JOB_STATUSES: ReadonlySet<string> = new Set(["SUCCESS", "FAILED", "CANCELLED"]);

/** How often `wait_for_job` re-reads what it waits on. */
const WAIT_POLL_MS = 2_000;

/** What `wait_for_job` waits when the caller names no timeout. */
const DEFAULT_WAIT_S = 30;

/** What `wait_for_job` tells a caller to wait before asking again. */
const NEXT_POLL_S = 5;

/**
 * How often a waiting `wait_for_job` sends a progress notification even when the stage has not
 * changed: often enough that a proxy or a client that drops a silent stream keeps it open.
 */
const PROGRESS_EVERY_MS = 15_000;

/** The most log lines one `get_job_logs` call returns. */
const LOG_PAGE_LINES = 500;

/**
 * The most UTF-8 bytes of log one `get_job_logs` call returns: about 16k tokens. A line is a runner's
 * chunk, not a terminal line, and 500 of them reached megabytes on a plan with a large provider
 * download (agent-path QA, 2026-12-24) — more than a model's context holds, so the call that read it
 * was the call that lost the conversation. The page stops at the last whole line that fits; the next
 * call resumes after it.
 */
export const LOG_PAGE_BYTES = 64 * 1024;

/** What replaces the rest of one line longer than {@link LOG_PAGE_BYTES} on its own. */
function lineCutNotice(omittedBytes: number): string {
	return `\n[alethia: ${omittedBytes} more bytes of this line are not shown here; the job page in the console has the full log]`;
}

/**
 * The lines of `lines` that fit in {@link LOG_PAGE_BYTES}, joined, and the id of the last one taken.
 * At least one line is always taken, so a caller following the cursor always moves forward; one that
 * does not fit on its own is cut, with a notice of how much was left out.
 */
export function boundedLogPage(lines: readonly { id: number; log_chunk: string }[]): {
	text: string;
	lastId: number | null;
	taken: number;
} {
	const parts: string[] = [];
	let used = 0;
	let lastId: number | null = null;
	for (const line of lines) {
		const bytes = Buffer.byteLength(line.log_chunk, "utf8") + (parts.length > 0 ? 1 : 0);
		if (used + bytes > LOG_PAGE_BYTES) {
			if (parts.length > 0) break;
			const kept = Buffer.from(line.log_chunk, "utf8").subarray(0, LOG_PAGE_BYTES).toString("utf8");
			parts.push(kept + lineCutNotice(bytes - Buffer.byteLength(kept, "utf8")));
			lastId = line.id;
			break;
		}
		parts.push(line.log_chunk);
		used += bytes;
		lastId = line.id;
	}
	return { text: parts.join("\n"), lastId, taken: parts.length };
}

/** The prefix that keeps an MCP idempotency key apart from the in-app agent's approval keys. */
const MCP_KEY_PREFIX = "mcp:";

/** The default dependencies: the server actions and reads every other surface uses. */
export const defaultHandlerDeps: HandlerDeps = {
	queuePlan: ({ projectId, environmentId, key, destroy }) =>
		planProject(projectId, null, environmentId, key, { destroy }),
	queueDeploy: async ({ projectId, environmentId, planJobId, approvalId }) => {
		const { jobId } = await provisionProject(projectId, planJobId, null, environmentId, null, approvalId);
		return { jobId };
	},
	queueDestroy: async ({ projectId, environmentId, approvalId }) => {
		const { jobId } = await destroyProject(projectId, environmentId, null, { approvalId });
		return { jobId };
	},
	findOwnApproval,
	requestApproval: requestOwnApproval,
	readApproval: readOwnOrgApproval,
	approvePath: approvePathForOrg,
	destroyPlanFor,
	jobStatus: readJobStatus,
	jobProgress: readJobProgress,
	cloudAccountState: readCloudAccountState,
	jobLogPage: readJobLogPage,
	cancelJob: (jobId) => cancelJob({ jobId }),
	// Loaded when first called: the release path reaches the state store and the module templates,
	// which no other tool here needs at import time.
	requestRelease: async (actor, call) => (await import("@/lib/deletion/release-request")).requestRelease(actor, call),
	requestProjectDelete: async (actor, call) =>
		(await import("@/lib/deletion/project-delete-request")).requestProjectDelete(actor, call),
	queueScan: ({ repo, key }) => scanRepo(repo, { idempotencyKey: key }),
	sendFeedback: sendAgentFeedback,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: () => Date.now(),
};

/** The output `request_apply` / `request_destroy` answer for `view`. */
type ApprovalRequestResult = z.input<(typeof EXTERNAL_TOOLS)["request_apply"]["outputSchema"]>;

/**
 * `view` as the approval tools answer it, with the job it started when there is one. `approve_url` is
 * absolute — the MCP client shows it outside the console — and is built on the caller's org, which is
 * the org the approval belongs to (every approval read here is the caller's own).
 */
async function approvalResult(
	deps: HandlerDeps,
	view: ApprovalView,
	ctx: HandlerContext,
	jobId: string | null,
): Promise<ApprovalRequestResult> {
	const path = await deps.approvePath(ctx.actor.orgId, view.id);
	return {
		approval_id: view.id,
		status: jobId ? "consumed" : view.status,
		approve_url: new URL(path, ctx.appOrigin).toString(),
		digest_prefix: view.digest_prefix,
		expires_at: view.expires_at,
		job_id: jobId,
	};
}

/**
 * The environment, project and plan a deploy or destroy approval names, read from the record. A view
 * missing any of them (a project delete's, which names neither environment nor plan) queues nothing.
 */
function environmentTarget(view: ApprovalView): { projectId: string; environmentId: string; planJobId: string } {
	if (!view.project_id || !view.environment_id || !view.plan_job_id) {
		throw new McpToolRefusal("not_found", "That approval names no environment to deploy or destroy.");
	}
	return { projectId: view.project_id, environmentId: view.environment_id, planJobId: view.plan_job_id };
}

/**
 * Requests, or completes, `operation` of plan `planJobId` for the caller (steps 1, 3 and 4 in the
 * header). `queue` queues the job for an approved approval; it is handed the approval's own project,
 * environment and plan, read from the record, never from the caller's input.
 */
async function requestOrComplete(
	deps: HandlerDeps,
	ctx: HandlerContext,
	operation: ApplyOperation,
	planJobId: string,
	reason: string | undefined,
	queue: (approval: ApprovalView) => Promise<{ jobId: string }>,
): Promise<ApprovalRequestResult> {
	const own = await deps.findOwnApproval(ctx.actor, planJobId, operation);
	if (own?.status === "consumed" && own.consumed_job_id) {
		return approvalResult(deps, own, ctx, own.consumed_job_id);
	}
	const view =
		own?.status === "approved"
			? own
			: await deps.requestApproval(ctx.actor, { planJobId, operation, reason: reason ?? null });
	if (view.status !== "approved") return approvalResult(deps, view, ctx, null);
	const { jobId } = await queue(view);
	return approvalResult(deps, view, ctx, jobId);
}

/**
 * `err`, which refused queueing a plan of project `projectId`, as the refusal the agent can act on: a
 * refusal to queue a job is named from the project's record (no cloud account; one not verified) so
 * the agent is given the console page where only a person can fix it (A-23). Anything else is
 * returned as it was thrown. The refusal's own sentence is kept.
 */
async function namedPlanRefusal(deps: HandlerDeps, ctx: HandlerContext, projectId: string, err: unknown): Promise<unknown> {
	if (!(err instanceof Error) || err.name !== "JobRefusalError") return err;
	let state: CloudAccountState;
	try {
		state = await deps.cloudAccountState(ctx.actor, projectId);
	} catch {
		return err;
	}
	if (state === "missing") return new McpToolRefusal("no_cloud_account", err.message);
	if (state === "unverified") return new McpToolRefusal("cloud_not_verified", err.message);
	return err;
}

/**
 * What `list_more_tools` says on a connection whose URL named its `?features=` groups: the tools outside
 * them are not callable here, and an agent cannot change its own server URL.
 */
export const MORE_TOOLS_NAMED_NOTE =
	"This connection's URL names its tool groups in ?features=. A tool outside them needs a person to add its group to the connector URL (or use ?features=all) and reconnect.";

/** The declared tools this module serves: the operations, the job tools, the scan, feedback and tool discovery. */
const OPERATION_TOOL_NAMES = [
	"scan_repo",
	"plan",
	"request_apply",
	"request_destroy",
	"request_release",
	"request_project_delete",
	"wait_for_job",
	"get_job_logs",
	"cancel_job",
	"send_feedback",
	"list_more_tools",
] as const satisfies readonly ExternalToolName[];

/** One of {@link OPERATION_TOOL_NAMES}. */
export type OperationToolName = (typeof OPERATION_TOOL_NAMES)[number];

/**
 * The tools the domain modules (lib/ai/mcp/domains/<domain>/handlers.ts) serve, in the order surface.ts
 * lists their domains. Every domain is already listed (beta seams, #10663), so a domain lane adds a
 * handler in its own directory and never edits this file; today every list is empty.
 */
const DOMAIN_TOOL_NAMES = [
	...HANDOFF_TOOL_NAMES,
	...PROJECTS_TOOL_NAMES,
	...ENVIRONMENTS_TOOL_NAMES,
	...DEPLOYMENTS_TOOL_NAMES,
	...LOGS_TOOL_NAMES,
	...METRICS_TOOL_NAMES,
	...ACTIVITY_TOOL_NAMES,
	...UPGRADES_TOOL_NAMES,
	...BACKUPS_TOOL_NAMES,
	...DRIFT_TOOL_NAMES,
] as const satisfies readonly ExternalToolName[];

/** One of {@link DOMAIN_TOOL_NAMES}. */
type DomainToolName = (typeof DOMAIN_TOOL_NAMES)[number];

/**
 * Every declared tool that has a handler, across the handler modules: the reads
 * (lib/ai/mcp/reads.ts), the design tools (lib/ai/mcp/design.ts), the proposal tools
 * (lib/ai/mcp/proposals.ts), the ones here, the `access`
 * group (lib/ai/mcp/identity/index.ts), and the domain modules ({@link DOMAIN_TOOL_NAMES}). Today that is every declared tool;
 * `tests/lib/ai/mcp/surface.test.ts` fails when a declared tool is missing.
 */
export const HANDLED_TOOL_NAMES = [
	...READ_TOOL_NAMES,
	...DESIGN_TOOL_NAMES,
	...PROPOSAL_TOOL_NAMES,
	...OPERATION_TOOL_NAMES,
	...ACCESS_TOOL_NAMES,
	...DOMAIN_TOOL_NAMES,
] as const satisfies readonly ExternalToolName[];

/** One of {@link HANDLED_TOOL_NAMES}. */
export type HandledToolName = (typeof HANDLED_TOOL_NAMES)[number];

/** True when `name` is a declared tool this module serves. */
export function isHandledToolName(name: string): name is HandledToolName {
	return isEnumMember(name, HANDLED_TOOL_NAMES);
}

/**
 * The operation, job, scan and feedback handlers, over `deps`, and the domain modules' handlers. The
 * server spreads this into the handler of every declared tool, so a domain module's handler is served
 * from here without an edit to server.ts.
 */
export function createHandlers(deps: HandlerDeps = defaultHandlerDeps): Record<OperationToolName | DomainToolName, HandledTool> {
	return {
		...createDomainHandlers(),
		scan_repo: served(EXTERNAL_TOOLS.scan_repo, async (input) => {
			try {
				const { jobId } = await deps.queueScan({
					repo: input.repo,
					key: `${MCP_KEY_PREFIX}${input.idempotency_key}`,
				});
				return { job_id: jobId };
			} catch (err) {
				if (err instanceof AiBudgetError) throw budgetRefusal(err);
				throw err;
			}
		}),

		// Reads only what the server computed for this connection: the tools it can call and is not listed.
		list_more_tools: served(EXTERNAL_TOOLS.list_more_tools, async (_input, ctx) => {
			const connection = ctx.connection ?? { unlisted: [], featuresNamed: false };
			return {
				tools: [...connection.unlisted],
				note: connection.featuresNamed ? MORE_TOOLS_NAMED_NOTE : null,
			};
		}),

		send_feedback: served(EXTERNAL_TOOLS.send_feedback, async (input, ctx) => ({
			received: await deps.sendFeedback(ctx.actor, {
				text: input.text,
				missingCapability: input.missing_capability ?? null,
			}),
		})),

		plan: served(EXTERNAL_TOOLS.plan, async (input, ctx) => {
			// A destroy plan's key is kept apart from an apply plan's, so a reused key never answers one
			// kind of plan with the other's job.
			const destroy = input.destroy === true;
			try {
				const { jobId } = await deps.queuePlan({
					projectId: input.project_id,
					environmentId: input.environment_id,
					key: `${MCP_KEY_PREFIX}${destroy ? "destroy:" : ""}${input.idempotency_key}`,
					destroy,
				});
				return { job_id: jobId };
			} catch (err) {
				throw await namedPlanRefusal(deps, ctx, input.project_id, err);
			}
		}),

		request_apply: served(EXTERNAL_TOOLS.request_apply, (input, ctx) =>
			requestOrComplete(deps, ctx, "deploy", input.plan_job_id, input.reason, (approval) =>
				deps.queueDeploy({ ...environmentTarget(approval), approvalId: approval.id }),
			),
		),

		request_destroy: served(EXTERNAL_TOOLS.request_destroy, async (input, ctx) => {
			const planJobId = await deps.destroyPlanFor(ctx.actor, input.project_id, input.environment_id);
			return requestOrComplete(deps, ctx, "destroy", planJobId, input.reason, (approval) => {
				const { projectId, environmentId } = environmentTarget(approval);
				return deps.queueDestroy({ projectId, environmentId, approvalId: approval.id });
			});
		}),

		request_release: served(EXTERNAL_TOOLS.request_release, async (input, ctx) => {
			let outcome: ReleaseOutcome;
			try {
				// The bundle is the one the state makes now (`bundleSha256: null`): an agent never holds
				// its bytes; the person approving is shown its digest and downloads it in the console.
				outcome = await deps.requestRelease(ctx.actor, {
					projectId: input.project_id,
					environmentId: input.environment_id,
					confirmRef: input.confirm,
					reason: input.reason,
					bundleSha256: null,
				});
			} catch (err) {
				if (err instanceof ForbiddenError) {
					throw new McpToolRefusal(
						"forbidden",
						"Releasing an environment needs the Release environments permission (project:release) on its project. Owners hold it by default.",
					);
				}
				throw err;
			}
			if (outcome.status === "approval_required") {
				const path = await deps.approvePath(ctx.actor.orgId, outcome.approval.id);
				return {
					approval_id: outcome.approval.id,
					status: outcome.approval.status,
					approve_url: new URL(path, ctx.appOrigin).toString(),
					digest_prefix: outcome.approval.digest_prefix,
					expires_at: outcome.approval.expires_at,
					released: false,
					resources: null,
				};
			}
			return {
				approval_id: outcome.approvalId,
				status: "consumed" as const,
				approve_url: null,
				digest_prefix: outcome.bundleSha256.slice(0, 8),
				expires_at: null,
				released: true,
				resources: outcome.resources,
			};
		}),

		request_project_delete: served(EXTERNAL_TOOLS.request_project_delete, async (input, ctx) => {
			let outcome: ProjectDeleteRequestOutcome;
			try {
				outcome = await deps.requestProjectDelete(ctx.actor, {
					projectId: input.project_id,
					confirmRef: input.confirm,
					reason: input.reason,
				});
			} catch (err) {
				if (err instanceof ForbiddenError) {
					throw new McpToolRefusal(
						"forbidden",
						"Deleting a project needs the Destroy permission (project:destroy) on it. Owners, admins and operators hold it by default.",
					);
				}
				throw err;
			}
			if (outcome.status === "approval_required") {
				const path = await deps.approvePath(ctx.actor.orgId, outcome.approval.id);
				return {
					approval_id: outcome.approval.id,
					status: outcome.approval.status,
					approve_url: new URL(path, ctx.appOrigin).toString(),
					digest_prefix: outcome.approval.digest_prefix,
					expires_at: outcome.approval.expires_at,
					deleted: false,
				};
			}
			return {
				approval_id: outcome.approvalId,
				status: "consumed" as const,
				approve_url: null,
				digest_prefix: outcome.digestPrefix,
				expires_at: null,
				deleted: true,
			};
		}),

		wait_for_job: served(EXTERNAL_TOOLS.wait_for_job, async (input, ctx) => {
			const deadline = deps.now() + (input.timeout_s ?? DEFAULT_WAIT_S) * 1000;
			const { job_id: jobId, approval_id: approvalId } = input;
			// Progress is told when the stage changes, and at least every PROGRESS_EVERY_MS while waiting,
			// to a client that asked for it (server.ts): an agent sees the deploy move, and a proxy in front
			// of the console sees a stream that is not idle.
			let told: { stage: string; at: number } | null = null;
			for (;;) {
				const now = deps.now();
				const answer =
					jobId !== undefined
						? await (async () => {
								const job = await deps.jobProgress(jobId);
								const done = FINISHED_JOB_STATUSES.has(job.status);
								return {
									subject: "job" as const,
									status: job.status,
									stage: jobStage(job, now),
									done,
									job_id: jobId,
									next_poll_s: done ? null : NEXT_POLL_S,
								};
							})()
						: await (async () => {
								// The input schema admits exactly one of job_id and approval_id, so this is the
								// approval; an empty id would read as not found, never as some other approval.
								const approval = await deps.readApproval(ctx.actor, approvalId ?? "");
								const done = approval.status !== "pending";
								return {
									subject: "approval" as const,
									status: approval.status,
									stage: approvalStage(approval, now),
									done,
									job_id: approval.consumed_job_id,
									next_poll_s: done ? null : NEXT_POLL_S,
								};
							})();
				if (answer.done || now + WAIT_POLL_MS > deadline || ctx.signal?.aborted === true) return answer;
				if (told === null || told.stage !== answer.stage || now - told.at >= PROGRESS_EVERY_MS) {
					await ctx.progress?.(answer.stage);
					told = { stage: answer.stage, at: now };
				}
				await deps.sleep(WAIT_POLL_MS);
			}
		}),

		get_job_logs: served(EXTERNAL_TOOLS.get_job_logs, async (input) => {
			const afterId = input.cursor === undefined ? 0 : Number(input.cursor);
			if (!Number.isSafeInteger(afterId) || afterId < 0) {
				throw new McpToolRefusal("invalid_input", "cursor must be the next_cursor a previous call returned.");
			}
			const page = await deps.jobLogPage(input.job_id, afterId, LOG_PAGE_LINES);
			const bounded = boundedLogPage(page.lines);
			// Done only when this answer holds every line there will ever be: the log has settled, the
			// read reached its end, and no line was left behind for the byte budget.
			const done = page.settled && page.lines.length < LOG_PAGE_LINES && bounded.taken === page.lines.length;
			return {
				untrusted_output: bounded.text,
				next_cursor: bounded.lastId !== null ? String(bounded.lastId) : input.cursor ?? null,
				done,
			};
		}),

		cancel_job: served(EXTERNAL_TOOLS.cancel_job, async (input) => {
			const result = await deps.cancelJob(input.job_id);
			// A finished or already cancelled job is not an error: cancelling it changes nothing.
			if (!result.ok && result.error.kind !== "conflict") {
				// The action's kinds are kebab-case (`not-found`); every code this surface answers is snake_case.
				throw new McpToolRefusal(
					result.error.kind.replace(/-/g, "_"),
					"message" in result.error ? result.error.message : "The job could not be cancelled.",
				);
			}
			const { status } = await deps.jobStatus(input.job_id);
			return { job_id: input.job_id, status };
		}),
	};
}

/** The handlers of every domain module, in the order surface.ts lists their domains. */
function createDomainHandlers(): Record<DomainToolName, HandledTool> {
	return {
		...createHandoffHandlers(),
		...createProjectsHandlers(),
		...createEnvironmentsHandlers(),
		...createDeploymentsHandlers(),
		...createLogsHandlers(),
		...createMetricsHandlers(),
		...createActivityHandlers(),
		...createUpgradesHandlers(),
		...createBackupsHandlers(),
		...createDriftHandlers(),
	};
}
