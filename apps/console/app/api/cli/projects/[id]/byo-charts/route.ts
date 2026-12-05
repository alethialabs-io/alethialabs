// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// /api/cli/projects/:id/byo-charts — read, attach and detach the customer's own Helm charts (source='byo') attached to
// an environment. Gated on project `view`; org-scoped via an explicit projects.org_id filter (RLS
// bypassed here). Mirrors getProjectByoCharts (web) but omits the full scan report — status only.

import { NextResponse } from "next/server";
import { attachByoChart, detachByoChart } from "@/app/server/actions/byo-charts";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { BYO_CHARTS_LIST, listCliByoChartsPage } from "@/lib/cli/project-reads";
import {
	type CursorScope,
	MAX_PAGE_SIZE,
	parsePageOpts,
} from "@/lib/cli/paging";
import { byoWriteError, resolveByoScope } from "@/lib/cli/byo-write";
import { githubConnectorUrl, githubRepoRefusal, readGitHubRepoReach } from "@/lib/cli/github-app-refusal";
import {
	resolveCliEnvironment,
	resolveDefaultEnvironmentId,
} from "@/lib/cli/resolve-project";
import { cliJson } from "@/lib/cli/respond";
import {
	cliByoChartAttachResponse,
	cliByoChartsResponse,
	cliOkResponse,
} from "@/lib/validations/cli-contract";
import { attachChartBody, detachChartBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	const { searchParams } = new URL(req.url);
	const envParam = searchParams.get("env");
	const cursorScope: CursorScope = { orgId: actor.orgId, list: BYO_CHARTS_LIST };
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

		let environmentId: string | null;
		let environmentName = "";
		if (envParam) {
			const env = await resolveCliEnvironment(project.id, envParam);
			if (!env) {
				return NextResponse.json(
					{ error: `Environment "${envParam}" not found` },
					{ status: 404 },
				);
			}
			environmentId = env.id;
			environmentName = env.name;
		} else {
			environmentId = await resolveDefaultEnvironmentId(project.id);
		}
		if (!environmentId) {
			return cliJson(cliByoChartsResponse, { environment: environmentName, charts: [] });
		}

		return cliJson(
			cliByoChartsResponse,
			await listCliByoChartsPage(
				{ orgId: actor.orgId, projectId: project.id, environmentId, environmentName },
				opts,
			),
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Attaches (or updates) a BYO Helm chart in an environment. */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = attachChartBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Invalid request body: id and repo_url are required" },
			{ status: 400 },
		);
	}
	const b = parsed.data;

	try {
		const scope = await resolveByoScope(actor, id, req, "edit");
		if ("error" in scope) return scope.error;

		// A github.com repository the org's Alethia GitHub App cannot read is refused here, naming the
		// repository and the connector where access is granted (GIT-G3). A repository attached with its
		// own git credential does not go through the App and is not asked about.
		if (!b.git_credential_id) {
			const reach = await readGitHubRepoReach(actor, b.repo_url);
			if (!reach.ok) return githubRepoRefusal(reach, await githubConnectorUrl(actor));
		}

		const result = await runWithActor(actor, () =>
			attachByoChart({
				projectId: scope.projectId,
				environmentId: scope.environmentId,
				id: b.id,
				repoUrl: b.repo_url,
				chartPath: b.chart_path,
				ref: b.ref,
				namespace: b.namespace,
				valuesYaml: b.values_yaml ?? null,
				gitCredentialId: b.git_credential_id ?? null,
				values: b.values,
			}),
		);
		return cliJson(cliByoChartAttachResponse, { ok: true, id: result.id }, { status: 201 });
	} catch (err: unknown) {
		return byoWriteError(err);
	}
}

/** Detaches a BYO Helm chart from an environment. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = detachChartBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Invalid request body: id is required" },
			{ status: 400 },
		);
	}

	try {
		const scope = await resolveByoScope(actor, id, req, "edit");
		if ("error" in scope) return scope.error;

		await runWithActor(actor, () =>
			detachByoChart({
				projectId: scope.projectId,
				environmentId: scope.environmentId,
				id: parsed.data.id,
			}),
		);
		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		return byoWriteError(err);
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
export const DELETE = withCliIdempotency(handleDelete);
