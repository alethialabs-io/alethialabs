// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getServiceDb } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { verifyRunnerMayReadJob, verifyRunnerToken } from "@/lib/runners/auth";
import { eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Returns a PLAN job's recorded plan digest and the evidence receipt its runner signed over that plan,
 * to a runner that may read the job (see {@link verifyRunnerMayReadJob}): the runner that made the
 * plan, or the runner whose in-flight DEPLOY or DESTROY applies it.
 *
 * The applying runner checks that receipt's signature, and that it names the plan file it is about
 * to apply, before it signs the receipt of the apply. Only these two fields are returned, never the
 * plan job's snapshot or the rest of its metadata.
 */
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { runnerId, error: authError } = await verifyRunnerToken(req);
	if (authError) return authError;

	const { id: jobId } = await params;

	try {
		const read = await verifyRunnerMayReadJob(runnerId, jobId);
		if (read.error) return read.error;

		const db = getServiceDb();
		const [plan] = await db
			.select({
				job_type: jobs.job_type,
				plan_sha256: jobs.plan_sha256,
				verify_receipt: sql<unknown>`${jobs.execution_metadata} -> 'verify_receipt'`,
			})
			.from(jobs)
			.where(eq(jobs.id, jobId))
			.limit(1);
		if (!plan) {
			return NextResponse.json({ error: "Job not found" }, { status: 404 });
		}
		if (plan.job_type !== "PLAN") {
			return NextResponse.json({ error: "Not a plan job" }, { status: 409 });
		}
		return NextResponse.json({
			plan_sha256: plan.plan_sha256,
			verify_receipt: plan.verify_receipt ?? null,
		});
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
