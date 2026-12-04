// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { verifyCliToken } from "@/lib/cli/auth";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliRepositoriesResponse } from "@/lib/validations/cli-contract";
import { log } from "@/lib/observability/log";
import { authorizeCliQuiet } from "@/lib/authz/guard";
import { cliGitHubRepositories } from "@/lib/cli/github-app-refusal";

/**
 * `GET /api/cli/repositories/github` — `alethia repo list --provider github`.
 *
 * With a GitHub App on this console the list is the org's App installation (GIT-G3, D7): its active
 * installations' repositories, or a refusal naming why there are none and linking the GitHub
 * connector — the same states the console's picker shows. Reading it needs `view` on the org's
 * connectors. With no App, the repositories are listed through the person's OAuth token as before.
 */
export async function GET(req: Request) {
	const { error: authError } = await verifyCliToken(req);
	if (authError) {
		return authError;
	}

	try {
		const auth = await authorizeCliQuiet(req, "view", { type: "connector" });
		if ("error" in auth) return auth.error;
		const fromApp = await cliGitHubRepositories(auth.actor);
		if (fromApp) return fromApp;
	} catch (error) {
		log.error("[CLI] Error reading the GitHub App installation", { err: error });
		return NextResponse.json({ error: "Failed to fetch repositories" }, { status: 500 });
	}

	const providerToken = req.headers.get("X-Provider-Token");

	if (!providerToken) {
		return NextResponse.json(
			{
				error: "GitHub token missing. Please log in again via the CLI to capture your token.",
			},
			{ status: 400 }
		);
	}

	try {
		const response = await fetch(
			"https://api.github.com/user/repos?per_page=100&sort=updated",
			{
				headers: {
					Authorization: `Bearer ${providerToken}`,
					Accept: "application/vnd.github.v3+json",
				},
			}
		);

		if (!response.ok) {
			const errBody = await response.text();
			return NextResponse.json(
				{ error: `GitHub API error: ${response.status} ${errBody}` },
				{ status: response.status }
			);
		}

		const repos = await response.json();

		const repositories = repos.map(
			(repo: {
				id: number;
				name: string;
				full_name: string;
				html_url: string;
				private: boolean;
				default_branch: string;
			}) => ({
				id: repo.id.toString(),
				name: repo.name,
				full_name: repo.full_name,
				url: repo.html_url,
				private: repo.private,
				default_branch: repo.default_branch,
				provider: "github",
			})
		);

		return cliJson(cliRepositoriesResponse, { repositories });
	} catch (error) {
		log.error("[CLI] Error fetching GitHub repositories", { err: error });
		return NextResponse.json(
			{ error: "Failed to fetch repositories" },
			{ status: 500 }
		);
	}
}
