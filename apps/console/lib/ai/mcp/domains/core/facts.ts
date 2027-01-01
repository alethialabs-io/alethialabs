// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Two reads the operation tools (lib/ai/mcp/handlers.ts) answer from, each under the reader's own
// tenancy scope and the same authorization the console's reads use:
//
//   - `readJobProgress`: where a job stands, for `wait_for_job`'s `stage` (A-22): its status, when it
//     was queued and started, and the last phase marker the runner wrote on the SYSTEM stream (the
//     marker the job page's Log tab draws its sections from, lib/jobs/log-phases.ts).
//   - `readCloudAccountState`: whether a project has a cloud account, and whether it is verified, so
//     a refused plan is answered `no_cloud_account` or `cloud_not_verified` from the record rather
//     than from the wording of the refusal (A-23).

import "server-only";
import { and, desc, eq, like } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import { withActorScope, withScope } from "@/lib/db";
import { cloudIdentities, jobLogs, jobs, projects } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { type LogPhase, parsePhaseMarker } from "@/lib/jobs/log-phases";
import type { Actor } from "@/lib/authz/types";

/** Where a job stands, as `wait_for_job` reports it. */
export interface JobProgress {
	status: string;
	/** When it was queued. */
	queuedAt: Date;
	/** When a runner started it; null while queued. */
	startedAt: Date | null;
	/** The phase the runner last named, and when; null before the first marker (or on an older runner). */
	phase: { name: LogPhase; at: Date } | null;
}

/** The SYSTEM-stream prefix every phase marker starts with. */
const PHASE_MARKER_PREFIX = "::phase ";

/**
 * Where job `jobId` stands. Refuses (not-found) a job the reader cannot see, exactly as the job page's
 * status read does (lib/rpc/procedures/jobs.ts `readJobStatus`).
 */
export async function readJobProgress(jobId: string): Promise<JobProgress> {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx
			.select({ status: jobs.status, created_at: jobs.created_at, started_at: jobs.started_at, claimed_at: jobs.claimed_at })
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!job) throw new ActionRefusal("not-found", "Job not found.");
		// The newest marker line only: an index scan on the job's lines, newest first.
		const markers = await tx
			.select({ text: jobLogs.log_chunk, stream_type: jobLogs.stream_type })
			.from(jobLogs)
			.where(and(eq(jobLogs.job_id, jobId), eq(jobLogs.stream_type, "SYSTEM"), like(jobLogs.log_chunk, `${PHASE_MARKER_PREFIX}%`)))
			.orderBy(desc(jobLogs.id))
			.limit(5);
		let phase: JobProgress["phase"] = null;
		for (const line of markers) {
			const marker = parsePhaseMarker(line);
			if (marker?.kind === "phase") {
				phase = { name: marker.phase, at: new Date(marker.at) };
				break;
			}
			// An end marker: the job has finished its phases; its status says how.
			if (marker?.kind === "end") break;
		}
		return { status: job.status, queuedAt: job.created_at, startedAt: job.started_at ?? job.claimed_at, phase };
	});
}

/**
 * What a project's cloud account says about a refused plan: none linked, linked but not verified, or
 * nothing this read can name (verified, or a project the reader cannot see).
 */
export type CloudAccountState = "missing" | "unverified" | "other";

/**
 * Whether project `projectId` has a cloud account, and whether the reader can see it verified. Read
 * only to name a refusal the plan already made; it decides nothing.
 */
export async function readCloudAccountState(actor: Actor, projectId: string): Promise<CloudAccountState> {
	return withActorScope(actor, async (tx) => {
		const [project] = await tx
			.select({ cloud_identity_id: projects.cloud_identity_id })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		if (!project) return "other";
		if (!project.cloud_identity_id) return "missing";
		const [identity] = await tx
			.select({ is_verified: cloudIdentities.is_verified })
			.from(cloudIdentities)
			.where(eq(cloudIdentities.id, project.cloud_identity_id))
			.limit(1);
		return identity?.is_verified === true ? "other" : "unverified";
	});
}
