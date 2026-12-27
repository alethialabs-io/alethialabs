// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/jobs/{id}/related — what surrounds one job, for `alethia jobs get`: the plan →
// deploy → drift-check chain it belongs to, its re-run lineage, the typical duration of runs like it,
// the design writes a re-plan would pick up, and its approval request. The page's Details and Approval
// tabs read the same two readers (readJobRelatedAs, readJobApprovalOf). Read-only: nothing here
// decides a request.

import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { readJobConnectionsAs } from "@/lib/rpc/procedures/jobs";

/** Reads job `id`'s related jobs and approval request, enforcing view·job and the job's visibility. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id: jobId } = await params;

	const auth = await authorizeCli(req, "view", { type: "job", id: jobId });
	if ("error" in auth) return auth.error;
	// An id that is not a UUID names no job; answered here rather than as a database error.
	if (!z.uuid().safeParse(jobId).success) return NextResponse.json({ error: "Job not found" }, { status: 404 });

	// THE TENANCY BOUNDARY first, exactly as GET /api/cli/jobs/{id}: the job must be in the org the
	// credential is scoped to (`orgScope`, the guard's answer). The readers below run under the
	// actor's RLS scope, whose owner arm is the MINTING person for a service token, so without this a
	// token pinned to one org could read its minter's job in another.
	const [inScope] = await getServiceDb()
		.select({ id: jobs.id })
		.from(jobs)
		.where(and(eq(jobs.id, jobId), inArray(jobs.org_id, [...auth.orgScope]), await jobVisibleTo(auth.actor)))
		.limit(1);
	if (!inScope) return NextResponse.json({ error: "Job not found" }, { status: 404 });

	try {
		const found = await readJobConnectionsAs(auth.actor, jobId);
		if (found === null) return NextResponse.json({ error: "Job not found" }, { status: 404 });
		return NextResponse.json(found);
	} catch (err: unknown) {
		if (err instanceof ActionRefusal && err.kind === "not-found") {
			return NextResponse.json({ error: "Job not found" }, { status: 404 });
		}
		throw err;
	}
}
