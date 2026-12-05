// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { verifyCliToken } from "@/lib/cli/auth";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliRepositoriesResponse } from "@/lib/validations/cli-contract";
import { log } from "@/lib/observability/log";
import { authorizeCli } from "@/lib/authz/guard";
import { cliGitHubRepositories } from "@/lib/cli/github-app-refusal";

/**
 * `GET /api/cli/repositories/github` — `alethia repo list --provider github`.
 *
 * The list is the org's GitHub App installation (GIT-G3, D7): its active installations'
 * repositories, or a refusal naming why there are none and linking the GitHub connector — the same
 * states the console's picker shows. Reading it needs `view` on the org's connectors.
 *
 * The App is the only way (#8231, ruling G3). The `X-Provider-Token` the CLI still sends with every
 * repository request (GitLab's and Bitbucket's routes list with it) is never read here, so a person's
 * GitHub OAuth token lists nothing — not while the App is uninstalled, and not on a console with no
 * App at all.
 */
export async function GET(req: Request) {
	const { error: authError } = await verifyCliToken(req);
	if (authError) {
		return authError;
	}

	try {
		const auth = await authorizeCli(req, "view", { type: "connector" });
		if ("error" in auth) return auth.error;
		const listed = await cliGitHubRepositories(auth.actor);
		if (!listed.ok) return NextResponse.json(listed.refusal, { status: 409 });
		return cliJson(cliRepositoriesResponse, { repositories: listed.repositories });
	} catch (error) {
		log.error("[CLI] Error reading the GitHub App installation", { err: error });
		return NextResponse.json({ error: "Failed to fetch repositories" }, { status: 500 });
	}
}
