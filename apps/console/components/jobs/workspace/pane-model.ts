// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE PANE'S RULES (Jobs final design §3–§4), pure so each one is a unit test:
//
//   · which tabs a job has — a tab with nothing to show for this job is HIDDEN, never left empty;
//   · which tab opens first — Approval while a request waits; Changes for a finished plan, deploy,
//     destroy or drift check; Log for running, queued, failed and cancelled jobs; Details for probes
//     and scans;
//   · the ONE primary action in the header — Cancel, Review request, Deploy…, Re-plan, or none.

import { isWaitingApproval } from "@/lib/jobs/attention";
import { rerunRouteOf } from "@/lib/jobs/operation";
import type { ProvisionJobType } from "@/lib/db/schema";
import type { JobDetail } from "@/lib/rpc/procedures/jobs";
import type { ExecutionMetadata } from "@/types/jsonb.types";
import type { WorkspaceTab } from "./use-workspace-params";

/** What the rules read of a job (every field is on `jobs.detail`). */
export interface PaneJob {
	job_type: ProvisionJobType;
	status: string;
	project_id: string | null;
	environment_id: string | null;
	plan_job_id: string | null;
	destroy_plan: boolean;
	execution_metadata: ExecutionMetadata | null;
	/** The approval request this job is about, or null when there is none. */
	approval: { status: string; expires_at: string } | null;
}

/** The statuses of a job that has not finished. */
const LIVE: ReadonlySet<string> = new Set(["QUEUED", "CLAIMED", "PROCESSING"]);

/** True while a job is queued or running. */
export function isLive(job: Pick<PaneJob, "status">): boolean {
	return LIVE.has(job.status);
}

/** The kinds whose first tab is what they found (Details opens with "What it found"). */
const FINDING_KINDS: ReadonlySet<string> = new Set(["PROBE_CLUSTER", "IAC_SCAN", "CHART_SCAN", "ANALYZE_REPO"]);

/** True when a request on this job waits for a person at `now`. */
export function isWaiting(job: Pick<PaneJob, "approval">, now: number): boolean {
	return job.approval !== null && isWaitingApproval({ id: "", ...job.approval }, now);
}

/**
 * True when the Changes tab has something to show: a succeeded plan's resources, what a deploy or
 * destroy applied (against its plan), or a drift check's findings. Never for a job that has not
 * started.
 */
export function hasChanges(job: PaneJob): boolean {
	if (job.status === "QUEUED" || job.status === "CLAIMED") return false;
	switch (job.job_type) {
		case "PLAN":
			return job.status === "SUCCESS" && job.execution_metadata?.plan_result != null;
		case "DEPLOY":
		case "DESTROY":
			// Applied against planned, once it has started: what it changed, or where it stopped.
			return true;
		case "DETECT_DRIFT":
			return job.execution_metadata?.drift_posture != null;
		default:
			return false;
	}
}

/** The tabs a job shows, in order. */
export function tabsFor(job: PaneJob): WorkspaceTab[] {
	const tabs: WorkspaceTab[] = [];
	if (hasChanges(job)) tabs.push("changes");
	tabs.push("log");
	if (job.approval !== null) tabs.push("approval");
	tabs.push("details");
	return tabs;
}

/** The tab a job opens on when the link names none. */
export function defaultTab(job: PaneJob, now: number): WorkspaceTab {
	if (isWaiting(job, now)) return "approval";
	if (isLive(job) || job.status === "FAILED" || job.status === "CANCELLED") return "log";
	if (hasChanges(job)) return "changes";
	if (FINDING_KINDS.has(job.job_type)) return "details";
	return "log";
}

/** The tab to show: the link's, when this job has it, else the default. */
export function currentTab(job: PaneJob, asked: WorkspaceTab | null, now: number): WorkspaceTab {
	const tabs = tabsFor(job);
	if (asked !== null && tabs.includes(asked)) return asked;
	const fallback = defaultTab(job, now);
	return tabs.includes(fallback) ? fallback : (tabs[0] ?? "log");
}

/** What the pane's rules read of the detail row. */
export function paneJobOf(job: JobDetail): PaneJob {
	return {
		job_type: job.job_type,
		status: job.status,
		project_id: job.project_id,
		environment_id: job.environment_id,
		plan_job_id: job.plan_job_id,
		destroy_plan: job.destroy_plan,
		execution_metadata: job.execution_metadata,
		approval: job.approval,
	};
}

/**
 * How a job's pane opens: the tabs it has and the one it opens on when the link names none. The job
 * page's ROUTE skeleton is drawn from this (`JobsFocusSkeleton`), so it paints the tab row and the
 * first tab's frame the page will paint — a request's four steps rather than a block of text lines.
 */
export interface PaneOpening {
	tabs: WorkspaceTab[];
	tab: WorkspaceTab;
	/**
	 * The job opens on its Approval tab and the request carries the requester's note: the full-width
	 * dashed box the tab draws above its four steps, which the skeleton has to draw too or every block
	 * under it lands one box too high. Known only from the request's review (`jobs.approvalReview`), so
	 * false for every other opening and for a review that could not be read.
	 */
	note: boolean;
}

/** The opening of `job` at `now`; `note` is the review's answer, when the caller read it. */
export function paneOpeningOf(job: PaneJob, now: number, note = false): PaneOpening {
	const tab = currentTab(job, null, now);
	return { tabs: tabsFor(job), tab, note: tab === "approval" && note };
}

/** The tab a skeleton draws: the link's, when the job has it, else the opening's. */
export function openingTab(opening: PaneOpening, asked: WorkspaceTab | null): WorkspaceTab {
	return asked !== null && opening.tabs.includes(asked) ? asked : opening.tab;
}

/** The header's one primary action. */
export type PrimaryAction = "cancel" | "review" | "deploy" | "replan" | null;

/** True when this job can be re-planned from the page: a project's plan or deploy, finished. */
export function canReplan(job: PaneJob): boolean {
	if (isLive(job) || job.environment_id === null) return false;
	const route = rerunRouteOf({ job_type: job.job_type, project_id: job.project_id, environment_id: job.environment_id });
	return route.kind === "project";
}

/**
 * The header's primary action (§4). `replannedAs` is the job a re-plan of this one already queued
 * (re-run lineage), or null — a failure that was re-planned says so instead of offering it again.
 */
export function primaryAction(job: PaneJob, now: number, replannedAs: string | null = null): PrimaryAction {
	if (isLive(job)) return "cancel";
	if (isWaiting(job, now)) return "review";
	if (job.job_type === "PLAN" && job.status === "SUCCESS" && !job.destroy_plan && job.approval === null) return "deploy";
	const drifted = (job.execution_metadata?.drift_posture?.drifted ?? 0) > 0;
	if ((job.status === "FAILED" || job.status === "CANCELLED" || drifted) && canReplan(job) && replannedAs === null) return "replan";
	return null;
}

/** True when a job's evidence (a signed receipt) exists: a succeeded apply plan, deploy or destroy. */
export function hasReceipt(job: Pick<PaneJob, "job_type" | "status" | "destroy_plan">): boolean {
	if (job.status !== "SUCCESS") return false;
	if (job.job_type === "PLAN") return !job.destroy_plan;
	return job.job_type === "DEPLOY" || job.job_type === "DESTROY";
}

/** How far a running apply has got, from the runner's per-resource record (S8). */
export interface ApplyProgress {
	applied: number;
	total: number;
	/** The resource being changed now, or null between resources. */
	applying: string | null;
}

/** Whether a value is a plain JSON object. */
function isObject(v: unknown): v is { [key: string]: unknown } {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * `execution_metadata.apply_result` as progress, or null when the runner recorded none (one that
 * predates S8, or an apply that has not begun).
 */
export function applyProgressOf(metadata: unknown): ApplyProgress | null {
	if (!isObject(metadata) || !isObject(metadata.apply_result)) return null;
	const resources = metadata.apply_result.resources;
	if (!Array.isArray(resources) || resources.length === 0) return null;
	let applied = 0;
	let applying: string | null = null;
	for (const r of resources) {
		if (!isObject(r)) continue;
		if (r.state === "applied") applied++;
		else if (r.state === "applying" && applying === null && typeof r.address === "string") applying = r.address;
	}
	return { applied, total: resources.length, applying };
}

/** Which cancel a live job gets (§4): its copy, its safe button, and whether it is mid-apply. */
export type CancelKind = "queued" | "reading" | "applying";

/** The cancel kind of a live job, from its status and the phase its log is in. */
export function runStageOf(status: string, phase: string | null): CancelKind {
	if (status === "QUEUED") return "queued";
	return phase === "apply" || phase === "configure" ? "applying" : "reading";
}
