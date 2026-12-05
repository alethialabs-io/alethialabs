// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET  /api/cli/projects/:id/settings/management — where the project's design lives: `ui` or `git`,
//      the repository, branch and path, a ui → git switch still waiting, a git project's last sync.
// POST /api/cli/projects/:id/settings/management — change it (`alethia project update --manage-in`,
//      #8485): `switch_to_git` (repository, branch, path), `cancel_switch`, `switch_to_ui` (confirm).
//
// Reading needs project `view`; changing needs project `edit`, and switching back to the console also
// `project:leave_git_mode` (owner-only by default; asked inside lib/management-mode/switch.ts). The project is resolved in
// the caller's own org; the work is the same functions the console's server actions call.

import { NextResponse } from "next/server";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { managementRefusalResponse } from "@/lib/management-mode/http";
import {
	cancelSwitchToGit,
	readManagementState,
	resolveDesignRepository,
	SWITCH_REFUSAL_CODES,
	startSwitchToGit,
	switchToUi,
} from "@/lib/management-mode/switch";
import { cliProjectManagementResponse } from "@/lib/validations/cli-contract";
import { updateProjectManagementBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** The route's own failure: a 500 with the error's message. */
function failure(err: unknown): NextResponse {
	const refusal = managementRefusalResponse(err);
	if (refusal) return refusal;
	const message = err instanceof Error ? err.message : "Internal Server Error";
	return NextResponse.json({ error: message }, { status: 500 });
}

/** Answers where the project's design lives. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		return cliJson(cliProjectManagementResponse, await readManagementState(actor, project.id));
	} catch (err: unknown) {
		return failure(err);
	}
}

/** Switches the project ui ↔ git, or cancels a waiting switch, and answers the state after it. */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = updateProjectManagementBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{
				error:
					'Invalid request body: expected {"action":"switch_to_git","repository":"owner/name","branch":"…","path":"….yaml"}, {"action":"switch_to_ui","confirm":true} or {"action":"cancel_switch"}',
			},
			{ status: 400 },
		);
	}
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const body = parsed.data;
		switch (body.action) {
			case "switch_to_git": {
				const repoRowId = await resolveDesignRepository(actor.orgId, body.repository);
				if (!repoRowId) {
					return NextResponse.json(
						{
							error: `${body.repository} is not a repository of an active Alethia app installation of this organization.`,
							code: SWITCH_REFUSAL_CODES.repositoryNotAvailable,
						},
						{ status: 409 },
					);
				}
				const state = await startSwitchToGit(actor, project.id, { repoRowId, branch: body.branch, path: body.path });
				return cliJson(cliProjectManagementResponse, state);
			}
			case "cancel_switch": {
				const result = await cancelSwitchToGit(actor, project.id);
				return cliJson(cliProjectManagementResponse, {
					...result.state,
					cancelled_pull_request: { outcome: result.pull_request, number: result.pull_request_number },
				});
			}
			case "switch_to_ui":
				return cliJson(cliProjectManagementResponse, await switchToUi(actor, project.id, body.confirm));
		}
	} catch (err: unknown) {
		return failure(err);
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
