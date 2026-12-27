// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { rerunJob } from "@/app/server/actions/jobs";
import type { ActionError } from "@/lib/actions/result";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { getServiceDb } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";

/** A canonical UUID: anything else cannot name a job, and would only reach Postgres as a cast error. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The HTTP status each refusal of `rerunJob` answers with. */
function statusOf(error: ActionError): number {
	switch (error.kind) {
		case "validation":
			return 400;
		case "unauthenticated":
			return 401;
		case "entitlement":
			return 402;
		case "forbidden":
			return 403;
		case "not-found":
			return 404;
		case "conflict":
			return 409;
		default:
			return 500;
	}
}

/** The sentence a refusal carries, or a generic one for the kinds that carry none. */
function messageOf(error: ActionError): string {
	return "message" in error ? error.message : "The job could not be run again.";
}

/**
 * Runs a job again — the Jobs page's Re-plan, for the CLI — through the same `rerunJob` the console
 * calls (app/server/actions/jobs.ts; the rule is lib/jobs/operation.ts `rerunRouteOf`):
 *
 * - a project's plan is planned again against the same project and environment, and the new plan is
 *   recorded as a re-run of this one (the "Re-run as" lineage);
 * - a project's deploy queues nothing and says to plan again: a deploy applies a current reviewed
 *   plan, so nothing here can apply, approve or destroy;
 * - a destroy is refused; an allow-listed org-level job is re-queued as a copy of itself.
 *
 * The CLI route's org boundary is checked first, as on `GET /api/cli/jobs/{id}`: the read below runs
 * under RLS, whose owner arm is the MINTING person for a service token, so without it a token pinned
 * to one org could reach its minter's jobs in another. The action then runs as the CLI's actor
 * (`runWithActor`), so every permission it asks is asked of the token or session, not of a browser.
 */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id: jobId } = await params;
	const auth = await authorizeCli(req, "view", { type: "job", id: jobId });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	if (!UUID.test(jobId)) return NextResponse.json({ error: "Job not found" }, { status: 404 });
	const [inScope] = await getServiceDb()
		.select({ id: jobs.id })
		.from(jobs)
		.where(and(eq(jobs.id, jobId), inArray(jobs.org_id, [...auth.orgScope]), await jobVisibleTo(actor)))
		.limit(1);
	if (!inScope) return NextResponse.json({ error: "Job not found" }, { status: 404 });

	const result = await runWithActor(actor, () => rerunJob({ jobId }));
	if (!result.ok) {
		return NextResponse.json({ error: messageOf(result.error) }, { status: statusOf(result.error) });
	}
	return NextResponse.json({ id: result.data.id, rerun_of: jobId }, { status: 201 });
}

export const POST = withCliIdempotency(handlePost);
