// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET  /api/cli/projects/:id/delete — what `alethia project delete` reads before it asks for the
//      confirmation (#8877): the project and the `org/project` to type. While anything blocks the
//      delete it answers 409 `delete_blocked` with the blocker list instead (the CLI exits 7 and
//      prints it), read from `listDeleteBlockers` — never re-derived here.
// POST /api/cli/projects/:id/delete — delete the project. A person's own CLI login deletes directly;
//      an agent's request (a CLI request marked as made for one) and a service token's get
//      `approval_required` with a pending approval, and the same call made again once a person
//      approved it deletes (lib/deletion/project-delete-request.ts). The delete itself is the
//      console's (`deleteProjectIn`, lib/deletion/project-delete.ts).
//
// Both need `project:destroy` on the project, the console's project-delete permission.

import { NextResponse } from "next/server";
import { readCliAgentMark } from "@/lib/agents/cli-agent";
import { approvalErrorResponse, approvePathForOrg, cliApprovalActor } from "@/lib/approvals/http";
import { authorizeCli } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { cliMayActOnProject, resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import { DeleteBlockedError } from "@/lib/deletion/blockers";
import { deleteBlockedBody } from "@/lib/deletion/describe";
import { previewProjectDelete, requestProjectDelete } from "@/lib/deletion/project-delete-request";
import { cliProjectDeletePreviewResponse, cliProjectDeleteResponse } from "@/lib/validations/cli-contract";
import { deleteProjectBody } from "@/lib/validations/cli-request-bodies";

/** The 403 for a caller without `project:destroy`. */
function forbiddenResponse(): NextResponse {
	return NextResponse.json(
		{
			error: "Deleting a project needs the Destroy permission (project:destroy) on it. Owners, admins and operators hold it by default.",
			code: "forbidden",
		},
		{ status: 403 },
	);
}

/** The response for a refusal the delete path throws, or null for anything else (which is rethrown). */
function refusalResponse(err: unknown): NextResponse | null {
	if (err instanceof DeleteBlockedError) return NextResponse.json(deleteBlockedBody(err), { status: 409 });
	const approval = approvalErrorResponse(err);
	if (approval) return approval;
	if (err instanceof ForbiddenError) return forbiddenResponse();
	return null;
}

/**
 * The 403 for a caller who may view the already-resolved project `projectId` but lacks
 * `project:destroy` on it, or null when they hold it.
 */
async function destroyRefusal(actor: Actor, projectId: string): Promise<NextResponse | null> {
	return (await cliMayActOnProject(actor, projectId, "destroy")) ? null : forbiddenResponse();
}

/** Answers the project a delete is about and the `org/project` to type, or the blocker list. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	try {
		// The project in the caller's org that the caller may view (404 otherwise), then `project:destroy`.
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const refused = await destroyRefusal(actor, project.id);
		if (refused) return refused;
		const resolved = { projectId: project.id };
		const { subject, ref, blockers } = await previewProjectDelete(actor, resolved.projectId);
		if (blockers.length > 0) {
			return NextResponse.json(deleteBlockedBody(new DeleteBlockedError("project", blockers)), { status: 409 });
		}
		return cliJson(cliProjectDeletePreviewResponse, { project_id: subject.projectId, project_name: subject.projectName, ref });
	} catch (err: unknown) {
		const refused = refusalResponse(err);
		if (refused) return refused;
		throw err;
	}
}

/** Deletes the project, or records the approval the delete waits for. */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	// A device login is a `cli_session`, a service token itself, and a request `alethia mcp` made for
	// an agent tool call carries the agent mark: the three the release row of the approvals table tells
	// apart (lib/approvals/policy.ts), which a project delete shares.
	const credentialed = cliApprovalActor(auth);
	const actor: Actor = readCliAgentMark(req.headers) ? { ...credentialed, onBehalfOfAgent: true } : credentialed;
	const { id } = await params;

	const parsed = deleteProjectBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: 'Invalid request body: expected {"confirm":"org/project","reason":"…"}' }, { status: 400 });
	}
	try {
		// The project in the caller's org that the caller may view (404 otherwise), then `project:destroy`.
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const refused = await destroyRefusal(actor, project.id);
		if (refused) return refused;
		const resolved = { projectId: project.id };
		const outcome = await requestProjectDelete(actor, {
			projectId: resolved.projectId,
			confirmRef: parsed.data.confirm,
			reason: parsed.data.reason ?? null,
		});
		if (outcome.status === "deleted") {
			return cliJson(cliProjectDeleteResponse, {
				status: "deleted",
				project_id: resolved.projectId,
				project_name: outcome.projectName,
				approval_id: outcome.approvalId,
			});
		}
		return cliJson(cliProjectDeleteResponse, {
			status: "approval_required",
			approval: outcome.approval,
			approve_path: await approvePathForOrg(actor.orgId, outcome.approval.id),
		});
	} catch (err: unknown) {
		const refused = refusalResponse(err);
		if (refused) return refused;
		throw err;
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
