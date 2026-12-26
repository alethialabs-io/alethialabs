// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI's answer when the org's Alethia GitHub App cannot reach a repository (GIT-G3 canvas, "CLI
// and agents · one place to fix it"). A person and an agent driving the CLI read the same refusal: it
// names the repository and links the GitHub connector on Connectors (`?connect=github`, which opens
// the GitHub sheet). The CLI has no connector command for git and none is added.
//
// The answer is a 409 with `error` and `hint`: the CLI's existing refusal shape (packages/core/api
// reads both; pkg/clierr classes a 409 as a conflict), so no new exit code is chosen here.

import "server-only";

import { eq } from "drizzle-orm";
import type { z } from "zod";
import { NextResponse } from "next/server";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import {
	activeInstallationCovers,
	decideGitHubRepoReach,
	deriveGitHubAppState,
	type GitHubAppState,
	type GitHubRepoReach,
	githubFullName,
	readActiveInstallationRepos,
	readLiveInstallations,
} from "@/lib/git/github-app/connector-state";
import { loadAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { readPendingInstallRequest } from "@/lib/git/github-app/install-requests";
import { globalHref } from "@/lib/routing";
import type { cliRepositoriesResponse } from "@/lib/validations/cli-contract";

/** The personal scope's org segment in a console address. */
const PERSONAL_ORG_SEGMENT = "~";

/** Where the org's GitHub connector is, and how a sentence names the org. */
export interface GitHubConnectorTarget {
	/** `<console>/<org>/~/connectors?connect=github`, which opens the GitHub sheet. */
	url: string;
	/** The organization's slug, or "your personal account" for the personal scope. */
	orgLabel: string;
}

/**
 * The org's GitHub connector. The org segment is the organization's slug, or `~` for the personal
 * scope (and for an org with no slug, which the console addresses the same way).
 */
export async function githubConnectorTarget(actor: { userId: string; orgId: string }): Promise<GitHubConnectorTarget> {
	const slug = await orgSlugFor(actor);
	return {
		url: `${connectorsUrlFor(slug)}?connect=github`,
		orgLabel: slug ?? "your personal account",
	};
}

/** The organization's slug, or null for the personal scope and for an org with no slug. */
async function orgSlugFor(actor: { userId: string; orgId: string }): Promise<string | null> {
	if (actor.orgId === actor.userId) return null;
	const [row] = await getServiceDb()
		.select({ slug: organization.slug })
		.from(organization)
		.where(eq(organization.id, actor.orgId))
		.limit(1);
	return row?.slug ?? null;
}

/** `<console>/<org>/~/connectors` for an org segment ({@link githubConnectorTarget}'s rule). */
function connectorsUrlFor(slug: string | null): string {
	const base = getAuthConfig().baseURL.replace(/\/+$/, "");
	return `${base}${globalHref(slug ?? PERSONAL_ORG_SEGMENT, "connectors")}`;
}

/**
 * The organization's Connectors page, `<console>/<org>/~/connectors`. A connection made in a browser
 * (a git sign-in, the GitHub App's install) is handed off there with `?connect=<provider>`.
 */
export async function connectorsPageUrl(actor: { userId: string; orgId: string }): Promise<string> {
	return connectorsUrlFor(await orgSlugFor(actor));
}

/** The address of the org's GitHub connector ({@link githubConnectorTarget}). */
export async function githubConnectorUrl(actor: { userId: string; orgId: string }): Promise<string> {
	return (await githubConnectorTarget(actor)).url;
}

/**
 * Whether the org's App can read `repoUrl` (`decideGitHubRepoReach`), reading only what the answer
 * needs: nothing at all for a URL that is not github.com.
 */
export async function readGitHubRepoReach(
	actor: { userId: string; orgId: string },
	repoUrl: string,
): Promise<GitHubRepoReach> {
	const hosts = configuredGitProviderHosts();
	const fullName = githubFullName(repoUrl, hosts);
	if (fullName === null) return { ok: true };
	const [appConfigured, installations, pendingRequest, covered] = await Promise.all([
		loadAppCredentials().then(
			(app) => app !== null,
			() => false,
		),
		readLiveInstallations(actor),
		readPendingInstallRequest(actor, { loadApp: loadAppCredentialsFor }),
		activeInstallationCovers(actor, fullName),
	]);
	return decideGitHubRepoReach({
		repoUrl,
		appConfigured,
		installations,
		pendingRequest,
		covered: new Set<string>(covered ? [fullName.toLowerCase()] : []),
		hosts,
	});
}

/** The refusal's two lines for one unreachable repository. Pure. */
export function githubRepoRefusalText(
	reach: Exclude<GitHubRepoReach, { ok: true }>,
	connectorUrl: string,
): { error: string; hint: string } {
	const owner = reach.accountLogin ?? reach.fullName.split("/")[0] ?? reach.fullName;
	switch (reach.reason) {
		case "not_covered":
			return {
				error: `The Alethia app on GitHub can't see ${reach.fullName}.`,
				hint: `Grant it access to ${reach.fullName} on GitHub, then run this again. Manage the app here: ${connectorUrl}`,
			};
		case "not_installed":
			return {
				error: `The Alethia app isn't installed on GitHub for ${owner}, so it can't read ${reach.fullName}.`,
				hint: `Install it here, then run this again: ${connectorUrl}`,
			};
		case "pending_owner":
			return {
				error: `The Alethia app is waiting for an owner of ${owner} to approve it, so it can't read ${reach.fullName} yet.`,
				hint: `Run this again once they approve. See it here: ${connectorUrl}`,
			};
		case "suspended":
			return {
				error: `The Alethia app is suspended on GitHub for ${owner}, so it can't read ${reach.fullName}.`,
				hint: `Only an owner of ${owner} can unsuspend it. See it here: ${connectorUrl}`,
			};
	}
}

/** One repository of `repo list --provider github`, in the CLI contract's shape. */
export type CliGitHubRepository = z.infer<typeof cliRepositoriesResponse>["repositories"][number];

/** What `repo list --provider github` answers: the repositories, or the refusal's two lines. */
export type CliGitHubRepositories =
	| { ok: true; repositories: CliGitHubRepository[] }
	| { ok: false; refusal: { error: string; hint: string } };

/**
 * `alethia repo list --provider github` through the org's App (D7): the active installations'
 * repositories, or a refusal that says why there are none and links the GitHub connector. The App is
 * the only way GitHub repositories are listed (#8231, ruling G3): a console with no App refuses too,
 * and nothing is ever listed through a person's OAuth token. The route writes the answer, so the
 * statuses it declares are the ones it writes.
 */
export async function cliGitHubRepositories(actor: { userId: string; orgId: string }): Promise<CliGitHubRepositories> {
	const [appConfigured, installations, pendingRequest] = await Promise.all([
		loadAppCredentials().then(
			(app) => app !== null,
			() => false,
		),
		readLiveInstallations(actor),
		readPendingInstallRequest(actor, { loadApp: loadAppCredentialsFor }),
	]);
	const state = deriveGitHubAppState({
		appConfigured,
		installations,
		pendingRequest,
		viewerUserId: actor.userId,
	});
	if (state.kind === "installed" && state.installations.some((i) => i.status === "active")) {
		const rows = await readActiveInstallationRepos(actor);
		return {
			ok: true,
			repositories: rows.map((r) => ({
				id: r.provider_repo_id,
				name: r.full_name.slice(r.full_name.indexOf("/") + 1),
				full_name: r.full_name,
				url: `https://github.com/${r.full_name}`,
				private: r.private,
				default_branch: r.default_branch,
				provider: "github",
			})),
		};
	}
	const target = await githubConnectorTarget(actor);
	return { ok: false, refusal: githubListRefusalText(state, target) };
}

/** Why `repo list --provider github` has nothing to list, in the canvas's words. Pure. */
export function githubListRefusalText(
	state: GitHubAppState,
	target: GitHubConnectorTarget,
): { error: string; hint: string } {
	switch (state.kind) {
		case "not_configured":
			return {
				error: "No GitHub repositories: this instance has no Alethia app on GitHub yet.",
				hint: `An instance admin creates it from the GitHub connector: ${target.url}`,
			};
		case "not_installed":
			return {
				error: `No GitHub repositories: the Alethia app isn't installed for ${target.orgLabel}.`,
				hint: `Install it here: ${target.url}`,
			};
		case "pending_owner": {
			const owner = state.request.accountLogin ?? "the GitHub organization";
			return {
				error: `No GitHub repositories yet: the Alethia app is waiting for an owner of ${owner} to approve it.`,
				hint: `See it here: ${target.url}`,
			};
		}
		case "installed": {
			const owner = state.installations[0]?.accountLogin ?? target.orgLabel;
			return {
				error: `No GitHub repositories: the Alethia app is suspended on GitHub for ${owner}.`,
				hint: `Only an owner of ${owner} can unsuspend it. See it here: ${target.url}`,
			};
		}
	}
}

/** The 409 the CLI renders as a refusal with a next step. */
export function githubRepoRefusal(reach: Exclude<GitHubRepoReach, { ok: true }>, connectorUrl: string): NextResponse {
	return NextResponse.json(githubRepoRefusalText(reach, connectorUrl), { status: 409 });
}
