// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// POST /api/cli/projects/:id/sync/retry — re-run the project's last failed sync
// (`alethia project retry-sync`, #8485; lib/git/sync/retry.ts). Idempotent per merge commit: a retry
// while an attempt runs answers with that attempt (`created: false`). Refused with 409 and a `code`
// when nothing failed. Needs project `edit`; the project is resolved in the caller's own org.

import { NextResponse } from "next/server";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { retryRefusalError, retrySync } from "@/lib/git/sync/retry";
import { managementRefusalResponse } from "@/lib/management-mode/http";
import { cliSyncRetryResponse } from "@/lib/validations/cli-contract";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Queues (or finds running) the retry of the project's last failed sync. */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const outcome = await retrySync(actor.orgId, project.id);
		if (!outcome.ok) {
			const refusal = managementRefusalResponse(retryRefusalError(outcome.reason));
			if (refusal) return refusal;
			return NextResponse.json({ error: "Retry refused" }, { status: 409 });
		}
		return cliJson(cliSyncRetryResponse, {
			job_id: outcome.jobId,
			created: outcome.created,
			merge_sha: outcome.mergeSha,
			pull_request_number: outcome.pullRequestNumber,
			attempt: outcome.attempt,
		});
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
