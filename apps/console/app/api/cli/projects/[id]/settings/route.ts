// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET   /api/cli/projects/:id/settings — the project's own switches.
// PATCH /api/cli/projects/:id/settings — change them (`alethia project update`).
//
// Today there is one switch, `rescan_on_push` (GIT-G12): a push to one of the project's source
// repositories re-scans it and opens a re-scan pull request when the inferred stack changed. The
// column is only the opt-in. The trigger (lib/git/rescan/**) still refuses a Hobby org and a project
// that is not git-managed, whatever it says, so this route does not repeat those rules.
//
// Reading needs project `view`, changing needs project `edit`. Both are org-scoped by an explicit
// `projects.org_id` predicate: the service connection bypasses RLS, so that predicate is the tenancy
// wall, as in the protection route beside this one.

import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { cliJson } from "@/lib/cli/respond";
import { getServiceDb } from "@/lib/db";
import { projects } from "@/lib/db/schema";
import { cliProjectSwitchesResponse } from "@/lib/validations/cli-contract";
import { updateProjectSettingsBody } from "@/lib/validations/cli-request-bodies";

/** The project's settings, read in its org; null when the row is gone. */
async function readSettings(projectId: string, orgId: string) {
	const [row] = await getServiceDb()
		.select({ project_id: projects.id, rescan_on_push: projects.rescan_on_push })
		.from(projects)
		.where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
		.limit(1);
	return row ?? null;
}

/** Answers the project's settings. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "view");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const settings = await readSettings(project.id, actor.orgId);
		if (!settings) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		return cliJson(cliProjectSwitchesResponse, settings);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Changes the project's settings and answers them as stored. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = updateProjectSettingsBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{ error: 'Invalid request body: expected {"rescan_on_push": true|false}' },
			{ status: 400 },
		);
	}
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const [row] = await getServiceDb()
			.update(projects)
			.set({ rescan_on_push: parsed.data.rescan_on_push, updated_at: new Date() })
			.where(and(eq(projects.id, project.id), eq(projects.org_id, actor.orgId)))
			.returning({ project_id: projects.id, rescan_on_push: projects.rescan_on_push });
		if (!row) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		return cliJson(cliProjectSwitchesResponse, row);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
