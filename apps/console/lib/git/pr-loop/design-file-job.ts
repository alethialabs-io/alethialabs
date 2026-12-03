// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Queuing the DESIGN_FILE job that plans the `alethia.yaml` at one pull request head (spec
// git-app-pr-loop.md §4.4, GIT-G5), and finding the values files that file names.
//
// The job's snapshot is built by lib/jobs/design-file-snapshot.ts, which reads the project AS THE
// ACTOR and freezes the reads; the candidate file rides beside them. The job runs the CLI's own plan
// over it on a runner, and nothing from the repository is executed: the file is data, parsed and
// compared.
//
// At most one job per (pull request, head): the job key (job-keys.ts) on `uq_jobs_idempotency_key`
// makes a redelivered webhook, or two replicas, insert one job.

import { posix } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { parse } from "yaml";
import type { Actor } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { signedJob } from "@/lib/db/signed-job";
import { buildDesignFileSnapshot } from "@/lib/jobs/design-file-snapshot";
import { newTraceparent } from "@/lib/observability/trace";
import { notifyScaler } from "@/lib/scaler";
import { designFileJobKey } from "./job-keys";
import type { RequestedVia } from "./opened-via";

/** The most values files one design file may name. */
const MAX_VALUES_FILES = 32;

/**
 * Every `values_file:` path `content` names, as written, or null when the file is not YAML the loop
 * can read (the job then reports the parse error itself). Keys at any depth count; only non-empty
 * strings are paths (`values_file: ""` removes an override and names no file).
 */
export function valuesFilePaths(content: string): string[] | null {
	let doc: unknown;
	try {
		doc = parse(content);
	} catch {
		return null;
	}
	const out = new Set<string>();
	/** Collects `values_file` strings below `node`. */
	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		for (const [key, value] of Object.entries(node)) {
			if (key === "values_file" && typeof value === "string" && value !== "") out.add(value);
			else walk(value);
		}
	};
	walk(doc);
	return [...out].slice(0, MAX_VALUES_FILES);
}

/**
 * The repository path of values file `relative`, which the design file at `designPath` names relative
 * to its own directory — or null when it would leave the repository (absolute, or climbing above the
 * root). Mirrors the runner's `filepath.IsLocal` refusal.
 */
export function valuesFileRepoPath(designPath: string, relative: string): string | null {
	if (relative.startsWith("/") || relative.includes("\\") || relative.includes("\0")) return null;
	const joined = posix.normalize(posix.join(posix.dirname(designPath), relative));
	if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return null;
	const local = posix.normalize(relative);
	if (local === ".." || local.startsWith("../")) return null;
	return joined;
}

/** What the job is asked to plan. */
export interface DesignFilePlanRequest {
	projectId: string;
	pullRequestId: string;
	headSha: string;
	content: string;
	valuesFiles: Record<string, string>;
}

/**
 * Inserts a DESIGN_FILE job for `projectId` as `actor`, keyed `key`, or answers with the job already
 * holding that key. The ONLY place the loop inserts a job: a DESIGN_FILE job renders or plans a file
 * and never applies anything, so it needs no apply authorization
 * (tests/lib/approvals/apply-authorization.test.ts lists this file as `never`).
 *
 * `requestedVia` is the surface that asked, when it was not the board (a change pull request asked
 * from the CLI or over MCP, #8482): recorded on the job for the render's end to copy onto the pull
 * request row. Display only. A key that already holds a job keeps that job's value.
 */
export async function insertDesignFileJob(
	actor: Actor,
	projectId: string,
	snapshot: Record<string, unknown>,
	key: string,
	requestedVia: RequestedVia | null = null,
): Promise<{ jobId: string; created: boolean }> {
	const result = await withActorScope(actor, async (tx) => {
		const [inserted] = await tx
			.insert(jobs)
			.values(
				signedJob({
					user_id: actor.userId,
					org_id: actor.orgId,
					project_id: projectId,
					job_type: "DESIGN_FILE",
					initiated_by: "user",
					status: "QUEUED",
					config_snapshot: snapshot,
					idempotency_key: key,
					traceparent: newTraceparent(),
					requested_via: requestedVia,
				}),
			)
			.onConflictDoNothing({
				target: [jobs.org_id, jobs.project_id, jobs.user_id, jobs.idempotency_key],
				where: sql`idempotency_key IS NOT NULL`,
			})
			.returning({ id: jobs.id });
		if (inserted) return { jobId: inserted.id, created: true };
		const [existing] = await tx
			.select({ id: jobs.id })
			.from(jobs)
			.where(
				and(
					eq(jobs.org_id, actor.orgId),
					eq(jobs.project_id, projectId),
					eq(jobs.user_id, actor.userId), // authz-scope-ok: narrows a dedupe key to the loop actor's own job
					eq(jobs.idempotency_key, key),
				),
			)
			.limit(1);
		if (!existing) throw new Error("design file job key conflicted but matched no job");
		return { jobId: existing.id, created: false };
	});
	if (result.created) notifyScaler();
	return result;
}

/**
 * Queues the DESIGN_FILE plan job of one pull request head as `actor`, or answers with the one already
 * queued for it. Null when the actor cannot view the project (the snapshot builder's not-found).
 */
export async function enqueueDesignFilePlan(
	actor: Actor,
	request: DesignFilePlanRequest,
): Promise<{ jobId: string; created: boolean } | null> {
	const snapshot = await buildDesignFileSnapshot(actor, request.projectId, {
		mode: "plan",
		candidate: { content: request.content, values_files: request.valuesFiles },
	});
	if (!snapshot) return null;
	return insertDesignFileJob(actor, request.projectId, { ...snapshot }, designFileJobKey(request.pullRequestId, request.headSha));
}
