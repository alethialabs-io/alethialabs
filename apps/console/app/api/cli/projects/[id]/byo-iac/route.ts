// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// /api/cli/projects/:id/byo-iac — read, attach and detach the customer's BYO Terraform/OpenTofu source for an
// environment (or null when none). Gated on project `view`; org-scoped via an explicit
// projects.org_id filter (RLS bypassed here). Mirrors getIacSource (web) but omits the full scan
// report — status only.

import { NextResponse } from "next/server";
import { attachIacSource, detachIacSource } from "@/app/server/actions/byo-iac";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import { readCliIacSource } from "@/lib/cli/project-reads";
import { byoWriteError, resolveByoScope } from "@/lib/cli/byo-write";
import { githubConnectorUrl, githubRepoRefusal, readGitHubRepoReach } from "@/lib/cli/github-app-refusal";
import {
	resolveCliEnvironment,
	resolveDefaultEnvironmentId,
} from "@/lib/cli/resolve-project";
import { cliJson } from "@/lib/cli/respond";
import {
	cliByoChartAttachResponse,
	cliIacSourceResponse,
	cliOkResponse,
} from "@/lib/validations/cli-contract";
import { attachIacBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;
	const envParam = new URL(req.url).searchParams.get("env");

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
		if (!environmentId) return cliJson(cliIacSourceResponse, { source: null });

		return cliJson(cliIacSourceResponse, {
			source: await readCliIacSource({
				orgId: actor.orgId,
				projectId: project.id,
				environmentId,
				environmentName,
			}),
		});
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Attaches the environment's BYO IaC source. */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = attachIacBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		// The ACTUAL first issue, not a fixed sentence. This used to answer "repo_url is required"
		// whatever had failed, which for any rule but that one names the wrong field.
		const first = parsed.error.issues[0];
		const where = first === undefined || first.path.length === 0 ? "" : `${first.path.join(".")}: `;
		return NextResponse.json(
			{ error: `Invalid request body: ${where}${first?.message ?? "repo_url is required"}` },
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
			attachIacSource({
				projectId: scope.projectId,
				environmentId: scope.environmentId,
				repoUrl: b.repo_url,
				ref: b.ref ?? null,
				path: b.path,
				gitCredentialId: b.git_credential_id ?? null,
				varValues: b.var_values,
			}),
		);
		return cliJson(
			cliByoChartAttachResponse,
			{ ok: true, id: result.id },
			{ status: 201 },
		);
	} catch (err: unknown) {
		return byoWriteError(err);
	}
}

/** Detaches the environment's BYO IaC source. The environment is the whole address — an environment
 *  holds at most one source — so there is no body. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "edit", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	try {
		const scope = await resolveByoScope(actor, id, req, "edit");
		if ("error" in scope) return scope.error;

		await runWithActor(actor, () =>
			detachIacSource({
				projectId: scope.projectId,
				environmentId: scope.environmentId,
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
