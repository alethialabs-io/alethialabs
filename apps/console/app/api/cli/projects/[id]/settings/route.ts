// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET   /api/cli/projects/:id/settings — the project's own switches.
// PATCH /api/cli/projects/:id/settings — change them (`alethia project update`).
//
// Two switches:
//
//   - `rescan_on_push` (GIT-G12): a push to one of the project's source repositories re-scans it and
//     opens a re-scan pull request when the inferred stack changed. The column is only the opt-in. The
//     trigger (lib/git/rescan/**) still refuses a Hobby org and a project that is not git-managed,
//     whatever it says, so this route does not repeat those rules.
//   - `pr_plan_environments` (#8483): which environments get a candidate PLAN on a pull request. The
//     caller sends `"all"` or environment names; the column stores the ids those names resolve to in
//     THIS project (lib/git/pr-loop/plan-environments.ts), and the answer names them again. A name the
//     project does not have refuses the whole change with 400 and code `unknown_environment`.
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
import {
	planEnvironmentNames,
	type ProjectEnvironmentRef,
	resolvePlanEnvironments,
} from "@/lib/git/pr-loop/plan-environments";
import { projectEnvironmentRefs } from "@/lib/git/pr-loop/plan-environments-store";
import { cliProjectSwitchesResponse } from "@/lib/validations/cli-contract";
import { updateProjectSettingsBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** The columns the settings are read from and answered with. */
const SETTINGS_COLUMNS = {
	project_id: projects.id,
	rescan_on_push: projects.rescan_on_push,
	pr_plan_environments: projects.pr_plan_environments,
};

/** A stored settings row. */
interface SettingsRow {
	project_id: string;
	rescan_on_push: boolean;
	pr_plan_environments: string[] | null;
}

/** The settings as answered: the stored environment ids named against the project's environments. */
function answerOf(row: SettingsRow, environments: readonly ProjectEnvironmentRef[]) {
	return {
		project_id: row.project_id,
		rescan_on_push: row.rescan_on_push,
		pr_plan_environments: planEnvironmentNames(row.pr_plan_environments, environments),
	};
}

/** The project's settings, read in its org; null when the row is gone. */
async function readSettings(projectId: string, orgId: string): Promise<SettingsRow | null> {
	const [row] = await getServiceDb()
		.select(SETTINGS_COLUMNS)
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
		const environments = await projectEnvironmentRefs(project.id, actor.orgId);
		return cliJson(cliProjectSwitchesResponse, answerOf(settings, environments));
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Changes the project's settings and answers them as stored. */
async function handlePatch(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = updateProjectSettingsBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{
				error:
					'Invalid request body: expected {"rescan_on_push": true|false} and/or {"pr_plan_environments": "all" | ["<environment>", …]}',
			},
			{ status: 400 },
		);
	}
	try {
		const project = await resolveCliProjectAuthorized(actor, id, "edit");
		if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		const environments = await projectEnvironmentRefs(project.id, actor.orgId);
		const body = parsed.data;
		let planIds: readonly string[] | null | undefined;
		if (body.pr_plan_environments !== undefined) {
			const resolved = resolvePlanEnvironments(body.pr_plan_environments, environments);
			if (!resolved.ok) {
				return NextResponse.json(
					{
						error: `${project.project_name} has no environment named ${resolved.unknown.map((n) => `"${n}"`).join(", ")}. Pass "all" or names from \`alethia project env list\`.`,
						code: resolved.reason,
					},
					{ status: 400 },
				);
			}
			planIds = resolved.ids;
		}
		const [row] = await getServiceDb()
			.update(projects)
			.set({
				...(body.rescan_on_push !== undefined ? { rescan_on_push: body.rescan_on_push } : {}),
				...(planIds !== undefined ? { pr_plan_environments: planIds === null ? null : [...planIds] } : {}),
				updated_at: new Date(),
			})
			.where(and(eq(projects.id, project.id), eq(projects.org_id, actor.orgId)))
			.returning(SETTINGS_COLUMNS);
		if (!row) return NextResponse.json({ error: "Project not found" }, { status: 404 });
		return cliJson(cliProjectSwitchesResponse, answerOf(row, environments));
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PATCH = withCliIdempotency(handlePatch);
