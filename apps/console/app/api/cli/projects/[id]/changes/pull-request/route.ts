// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// POST /api/cli/projects/:id/changes/pull-request — `alethia changes open-pr` (#8481).
//
// In a git-managed project, opens (or brings up to date) the change pull request from everything
// staged in the project, through the board's own writer (lib/git/change-pr/request.ts →
// `startChangePullRequest`). Nothing is applied and no component is written: the merge's sync records
// the change. Gated on project `edit`, the verb the board's server action asks.
//
// 201 when this call queued the render (it created a render job), 200 when the same staged state was
// already rendering or had opened its pull request. A refusal is a 404 (the project) or a 409 (its state), with
// `{ error, code, hint }`, `code` one of CHANGE_PULL_REQUEST_REFUSALS.

import { NextResponse } from "next/server";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { type ChangePullRequestRequest, requestChangePullRequest } from "@/lib/git/change-pr/request";
import { cliChangePullRequestResponse } from "@/lib/validations/cli-contract";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** A started change pull request in the CLI's wire shape. */
function toWire(projectId: string, started: Extract<ChangePullRequestRequest, { ok: true }>) {
	return {
		project_id: projectId,
		job_id: started.jobId,
		branch: started.branch,
		created: started.created,
		state: started.state,
		pull_request: started.pullRequest,
	};
}

/** Opens, or brings up to date, the project's change pull request from its staged rows. */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) {
			return NextResponse.json({ error: "Project not found", code: "not_found" }, { status: 404 });
		}
		const started = await requestChangePullRequest(actor, project.id, { openedVia: "cli" });
		if (!started.ok) {
			const body = { error: started.message, code: started.reason, hint: started.hint, kinds: started.kinds };
			// Two literal answers: the OpenAPI drift test reads each status the handler writes.
			if (started.reason === "not_found") return NextResponse.json(body, { status: 404 });
			return NextResponse.json(body, { status: 409 });
		}
		if (started.created) {
			return cliJson(cliChangePullRequestResponse, toWire(project.id, started), { status: 201 });
		}
		return cliJson(cliChangePullRequestResponse, toWire(project.id, started));
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
