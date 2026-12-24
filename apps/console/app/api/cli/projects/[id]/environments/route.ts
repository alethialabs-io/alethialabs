// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import {
	ENVIRONMENTS_LIST,
	listCliEnvironmentsPage,
} from "@/lib/cli/project-reads";
import {
	type CursorScope,
	MAX_PAGE_SIZE,
	parsePageOpts,
} from "@/lib/cli/paging";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import {
	cliEnvironmentResponse,
	cliEnvironmentsResponse,
} from "@/lib/validations/cli-contract";
import { type AddEnvironmentRefusal, addProjectEnvironment } from "@/lib/environments/add-environment";
import { addEnvironmentBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** The status each refusal of an add answers with: a Fabric named and not found is a 404. */
const REFUSAL_STATUS: Record<AddEnvironmentRefusal, number> = {
	fabric_not_found: 404,
	no_fabric: 400,
	namespace_taken: 400,
	name_taken: 400,
};

/** Lists a project's environments (default first, then by creation). */
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	const { searchParams } = new URL(req.url);
	const cursorScope: CursorScope = { orgId: actor.orgId, list: ENVIRONMENTS_LIST };
	const parsed = parsePageOpts(searchParams, cursorScope);
	if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
	const asked = (key: string) => {
		const raw = searchParams.get(key);
		return raw !== null && raw !== "";
	};
	const opts =
		!asked("limit") && !asked("cursor")
			? { ...parsed.opts, limit: MAX_PAGE_SIZE }
			: parsed.opts;

	try {
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}

		return cliJson(
			cliEnvironmentsResponse,
			await listCliEnvironmentsPage({ orgId: actor.orgId, projectId: project.id }, opts),
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Adds a non-default environment to a project (name normalized by the shared env-name rule;
 *  region inherits the project). */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = addEnvironmentBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		// The name rules carry their own messages ("settings" is reserved, "must contain at least
		// one letter or number"); a bare "Invalid request body" would tell the operator nothing
		// about a name the server will never accept.
		const issue = parsed.error.issues[0];
		return NextResponse.json(
			{ error: issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body" },
			{ status: 400 },
		);
	}
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) {
			return NextResponse.json({ error: "Project not found" }, { status: 404 });
		}
		// The one add `create_environment` makes too (lib/environments/add-environment.ts).
		const outcome = await addProjectEnvironment(actor, project.id, parsed.data);
		if (!outcome.ok) {
			return NextResponse.json({ error: outcome.message }, { status: REFUSAL_STATUS[outcome.reason] });
		}
		return cliJson(cliEnvironmentResponse, { environment: outcome.environment }, { status: 201 });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
