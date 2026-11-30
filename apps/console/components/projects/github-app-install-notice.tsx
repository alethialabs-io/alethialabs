// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "install the GitHub App" notice on a project whose GitHub repositories are still read with the
// owner's OAuth token (#7011). Which projects that is, and how long it lasts, is decided in
// lib/git/github-app/oauth-fallback.ts; this file only says it. TEMPORARY: it goes with the fallback.

import { KeyRound } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { GitHubAppNotConfiguredError, loadAppCredentials } from "@/lib/git/github-app/credentials";
import { projectGitHubReposOnOAuthFallback } from "@/lib/git/github-app/oauth-fallback";
import { log } from "@/lib/observability/log";

/** The route that starts installing the App for the org the person acts in (app/api/git/github/install). */
export const GITHUB_APP_INSTALL_PATH = "/api/git/github/install";

/** The notice itself, for the repositories (`owner/name`) still read through the fallback. */
export function GitHubAppInstallNoticeView({ repos }: { repos: readonly string[] }) {
	if (repos.length === 0) return null;
	return (
		<Alert className="mb-6" data-testid="github-app-install-notice">
			<KeyRound aria-hidden />
			<AlertTitle>Install the Alethia Cloud GitHub App to keep repository access</AlertTitle>
			<AlertDescription>
				<p>
					Alethia reads {repos.join(", ")} with a personal GitHub sign-in, and that access is being
					retired. Install the App on {repos.length === 1 ? "this repository" : "these repositories"}{" "}
					to keep it.
				</p>
				<Button size="sm" render={<a href={GITHUB_APP_INSTALL_PATH} />}>
					Install the GitHub App
				</Button>
			</AlertDescription>
		</Alert>
	);
}

/** Whether this console has a GitHub App to install. A misconfigured App counts as none. */
async function appIsInstallable(): Promise<boolean> {
	try {
		return (await loadAppCredentials()) !== null;
	} catch (err) {
		if (err instanceof GitHubAppNotConfiguredError) return false;
		throw err;
	}
}

/**
 * The notice for one project, or nothing: shown only while some github.com repository of the project
 * is read through the OAuth fallback AND this console has an App to install.
 */
export async function GitHubAppInstallNotice({ projectId }: { projectId: string }) {
	return <GitHubAppInstallNoticeView repos={await reposToNotice(projectId)} />;
}

/**
 * The repositories the notice names: those read through the OAuth fallback, when this console has an
 * App to install; else none. A failure to work them out is none too: the notice must never take the
 * project page down.
 */
async function reposToNotice(projectId: string): Promise<string[]> {
	try {
		const repos = await projectGitHubReposOnOAuthFallback(projectId);
		if (repos.length === 0 || !(await appIsInstallable())) return [];
		return repos;
	} catch (err) {
		log.warn("[github-app] the install notice could not be worked out", { project_id: projectId, err });
		return [];
	}
}
