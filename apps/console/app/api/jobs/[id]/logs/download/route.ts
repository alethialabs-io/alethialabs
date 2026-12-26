// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, asc, eq, gt } from "drizzle-orm";
import { getOwner } from "@/lib/auth/owner";
import { getActiveScope } from "@/lib/auth/scope";
import { apiSignInPolicyRefusal, requestSignInPolicyDecision } from "@/lib/auth/step-up";
import { authorizeUserId } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { jobLogs, jobs } from "@/lib/db/schema";
import { isJobVisible } from "@/lib/jobs/visibility";
import { z } from "zod";

/** How many log rows one read of the download takes: the whole log is sent, a batch at a time. */
const LOG_DOWNLOAD_BATCH = 5_000;

/**
 * The whole log of a job as a text file (Jobs S10): one line per log line, in the order the job
 * wrote them, streamed a batch at a time, so a fifty-thousand-line log never sits in memory whole.
 *
 * The person's access is decided exactly as for the log stream (app/api/stream/jobs/[id]/route.ts):
 * `view` on the job from the PDP, the job's org bounded to the caller's tenancy, the org's sign-in
 * policy for this request's session, and the job's visibility. A job that fails any of them is
 * answered as one that does not exist.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const owner = await getOwner();
	if (!owner) return new Response("Unauthorized", { status: 401 });

	const { id: jobId } = await params;
	// A job id is a uuid; anything else names no job (and never reaches the header below).
	if (!z.uuid().safeParse(jobId).success) return new Response("Not found", { status: 404 });
	const forbid = await authorizeUserId(owner, "view", { type: "job", id: jobId });
	if (forbid) return forbid;
	const actor = await getActiveScope(owner);
	const db = getServiceDb();

	// The service DB bypasses RLS, so the tenant predicate is applied here by hand, as in the stream
	// route: the job's org is the active org, or the caller's personal org.
	const [job] = await db
		.select({
			org_id: jobs.org_id,
			project_id: jobs.project_id,
			job_type: jobs.job_type,
			environment_id: jobs.environment_id,
			config_snapshot: jobs.config_snapshot,
		})
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	const inScope = !!job && (job.org_id === actor.orgId || job.org_id === actor.userId); // authz-scope-ok
	if (!inScope) return new Response("Not found", { status: 404 });
	const jobOrgId = job.org_id === actor.orgId ? actor.orgId : actor.userId;
	const policy = await requestSignInPolicyDecision(req, owner, jobOrgId);
	if (policy.kind !== "ok") return apiSignInPolicyRefusal(policy, jobOrgId);
	if (!(await isJobVisible(actor, job))) return new Response("Not found", { status: 404 });

	const encoder = new TextEncoder();
	let after = 0;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const rows = await db
				.select({ id: jobLogs.id, log_chunk: jobLogs.log_chunk })
				.from(jobLogs)
				.where(and(eq(jobLogs.job_id, jobId), gt(jobLogs.id, after)))
				.orderBy(asc(jobLogs.id))
				.limit(LOG_DOWNLOAD_BATCH);
			if (rows.length > 0) {
				after = rows[rows.length - 1]?.id ?? after;
				controller.enqueue(encoder.encode(rows.map((r) => r.log_chunk.replace(/\n$/, "")).join("\n") + "\n"));
			}
			if (rows.length < LOG_DOWNLOAD_BATCH) controller.close();
		},
	});

	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Disposition": `attachment; filename="job-${jobId.slice(0, 8)}.log"`,
			"Cache-Control": "private, no-store",
		},
	});
}
