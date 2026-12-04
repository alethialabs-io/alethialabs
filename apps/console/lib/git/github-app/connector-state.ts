// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the GitHub connector says about the org's Alethia GitHub App (GIT-G3, #6936).
//
// The GitHub connector on the Connectors board is ONE connector with two parts (founder ruling
// 2026-12-02): the App installation is the ORG's connection — repositories, pull requests, checks —
// and the OAuth link stays as each PERSON's own GitHub account. This module answers the first part;
// the second is the board's existing token read (`token_health`).
//
// The answer is one of four states, decided here and nowhere else, so the card, the table row, the
// manage sheet and the board's Status facet cannot disagree about it:
//
//   - `not_configured` — this console has no GitHub App and the org has no installation. Only an
//                        instance admin can fix it (the App wizard, GIT-G8).
//   - `not_installed`  — the App exists; the org has no live installation and no pending request.
//                        `removed` installations read as this: an uninstall is a fresh start.
//   - `pending_owner`  — a member asked a GitHub organization's owners to install it (#8484).
//   - `installed`      — at least one installation is `active` or `suspended`. Active ones first.
//
// WHAT LEAVES THE SERVER. Logins, GitHub's own numeric ids as text, the repository selection, and a
// link to the installation's settings page on GitHub. No token, no key, no permission set beyond
// what the sheet prints. The installation's settings URL is built from fixed github.com paths and
// GitHub's numeric installation id (`isGitHubId`), so nothing a row holds is pasted into a URL raw.

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { githubRepoName } from "@/app/api/jobs/[id]/git-token/installation-token";
import { withActorScope } from "@/lib/db";
import { gitInstallationRepos, gitInstallations } from "@/lib/db/schema";
import { type GitProviderHosts, resolveGitProvider } from "@/lib/git/provider-host";
import { isGitHubId } from "./app-client";
import { GITHUB_WEB_HOST } from "./credentials";
import type { GitHubInstallRequestView } from "./install-requests";

/** One live installation of the App, as the GitHub connector prints it. */
export interface GitHubAppInstallationView {
	/** The `git_installations` row id. */
	id: string;
	/** The GitHub account the App is installed on (`acme`, or a person's login). */
	accountLogin: string;
	accountType: "organization" | "user";
	/** `all` — every repository of the account; `selected` — the ones an owner picked. */
	repositorySelection: "all" | "selected";
	status: "active" | "suspended";
	/** The installation's settings page on GitHub: add or remove repositories, suspend, uninstall. */
	manageUrl: string;
}

/** The org's App state; see the file header for what each kind means. */
export type GitHubAppState =
	| { kind: "not_configured" }
	| {
			kind: "not_installed";
			/**
			 * Whether a GitHub repository no installation covers is still read with a person's OAuth link
			 * (`githubOAuthRepoFallbackEnabled`, removed by #8231). The sheet says so only while it is.
			 */
			oauthRepoFallback: boolean;
	  }
	| {
			kind: "pending_owner";
			request: GitHubInstallRequestView;
			/** Whether the person reading the board is the one whose install recorded the request. */
			requestedByViewer: boolean;
	  }
	| {
			kind: "installed";
			/** Every active or suspended installation, active ones first, oldest first within each. */
			installations: GitHubAppInstallationView[];
	  };

/** The parts of a `git_installations` row this reads. */
export interface InstallationRow {
	id: string;
	installation_id: string;
	account_login: string;
	account_type: "organization" | "user";
	repository_selection: "all" | "selected";
	status: "pending_owner" | "active" | "suspended" | "removed";
}

/**
 * The settings page of one installation on github.com, or null when the installation id is not
 * GitHub's numeric shape. An organization's installation lives under the organization; a personal
 * account's under that person's settings, which only they can open.
 */
export function installationManageUrl(row: Pick<InstallationRow, "installation_id" | "account_login" | "account_type">): string | null {
	if (!isGitHubId(row.installation_id)) return null;
	const base = `https://${GITHUB_WEB_HOST}`;
	return row.account_type === "organization"
		? `${base}/organizations/${encodeURIComponent(row.account_login)}/settings/installations/${row.installation_id}`
		: `${base}/settings/installations/${row.installation_id}`;
}

/**
 * Decides the App state from what was read. Pure.
 *
 * A live installation outranks a pending request (the request is about to be resolved by the
 * install that created it), and either outranks the App being unconfigured: an installation made
 * before the App's registration went away still has repositories the org's projects name, and its
 * sheet is where that is seen.
 */
export function deriveGitHubAppState(input: {
	appConfigured: boolean;
	installations: readonly InstallationRow[];
	pendingRequest: GitHubInstallRequestView | null;
	viewerUserId: string;
	oauthRepoFallback: boolean;
}): GitHubAppState {
	const live: GitHubAppInstallationView[] = [];
	for (const status of ["active", "suspended"] as const) {
		for (const row of input.installations) {
			if (row.status !== status) continue;
			const manageUrl = installationManageUrl(row);
			if (!manageUrl) continue;
			live.push({
				id: row.id,
				accountLogin: row.account_login,
				accountType: row.account_type,
				repositorySelection: row.repository_selection,
				status,
				manageUrl,
			});
		}
	}
	if (live.length > 0) return { kind: "installed", installations: live };
	if (input.pendingRequest) {
		return {
			kind: "pending_owner",
			request: input.pendingRequest,
			requestedByViewer: input.pendingRequest.requestedBy === input.viewerUserId,
		};
	}
	return input.appConfigured
		? { kind: "not_installed", oauthRepoFallback: input.oauthRepoFallback }
		: { kind: "not_configured" };
}

/**
 * The org's live (`active` or `suspended`) installations, oldest first. On the app role under the
 * actor's scope, with the org predicate stated as well, so it can only ever read the actor's org.
 */
export async function readLiveInstallations(actor: { userId: string; orgId: string }): Promise<InstallationRow[]> {
	return withActorScope(actor, (tx) =>
		tx
			.select({
				id: gitInstallations.id,
				installation_id: gitInstallations.installation_id,
				account_login: gitInstallations.account_login,
				account_type: gitInstallations.account_type,
				repository_selection: gitInstallations.repository_selection,
				status: gitInstallations.status,
			})
			.from(gitInstallations)
			.where(and(eq(gitInstallations.org_id, actor.orgId), inArray(gitInstallations.status, ["active", "suspended"])))
			.orderBy(asc(gitInstallations.created_at)),
	);
}

/** Whether the org has an active or suspended installation; the repository picker then offers GitHub. */
export async function orgHasLiveInstallation(actor: { userId: string; orgId: string }): Promise<boolean> {
	return (await readLiveInstallations(actor)).length > 0;
}

/** The most installation repositories the picker lists. Past it, search is the way in. */
export const PICKER_REPO_CAP = 1000;

/** One repository an active installation can see, as the picker lists it. */
export interface InstallationRepoRow {
	provider_repo_id: string;
	full_name: string;
	default_branch: string;
	private: boolean;
}

/**
 * The repositories the org's ACTIVE installations can see now (`removed_at` null), by name, at most
 * {@link PICKER_REPO_CAP}. A suspended installation lends nothing: the App cannot read its
 * repositories. Same scoping as {@link readLiveInstallations}.
 */
export async function readActiveInstallationRepos(actor: { userId: string; orgId: string }): Promise<InstallationRepoRow[]> {
	return withActorScope(actor, (tx) =>
		tx
			.select({
				provider_repo_id: gitInstallationRepos.provider_repo_id,
				full_name: gitInstallationRepos.full_name,
				default_branch: gitInstallationRepos.default_branch,
				private: gitInstallationRepos.private,
			})
			.from(gitInstallationRepos)
			.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
			.where(
				and(
					eq(gitInstallations.org_id, actor.orgId),
					eq(gitInstallations.status, "active"),
					isNull(gitInstallationRepos.removed_at),
				),
			)
			.orderBy(asc(gitInstallationRepos.full_name))
			.limit(PICKER_REPO_CAP),
	);
}

/**
 * Whether the org's Alethia GitHub App can read one repository, for a command that names it by URL
 * (`alethia iac attach --repo`, `alethia chart attach --repo`; GIT-G3 canvas, "CLI and agents").
 *
 *   - `ok`            — not a github.com repository, no App on this console, or an active
 *                       installation lists it. Also `ok` with no installation while the OAuth fallback
 *                       is on (#8231): a job still reads such a repository through its owner's link, so
 *                       refusing it here would be stricter than the run.
 *   - `not_covered`   — the org has an active installation and it does not list this repository.
 *   - `not_installed` / `pending_owner` / `suspended` — no active installation, and no fallback.
 *
 * `fullName` is `owner/name` as the URL spelled it, for the sentence that names it.
 */
export type GitHubRepoReach =
	| { ok: true }
	| { ok: false; reason: "not_covered" | "not_installed" | "pending_owner" | "suspended"; fullName: string; accountLogin: string | null };

/** What {@link githubRepoReach} reads, injectable for a test. */
export interface GitHubRepoReachInput {
	repoUrl: string;
	appConfigured: boolean;
	oauthRepoFallback: boolean;
	installations: readonly InstallationRow[];
	pendingRequest: GitHubInstallRequestView | null;
	/** The lower-case `owner/name`s the active installations list, among the one asked about. */
	covered: ReadonlySet<string>;
	hosts: GitProviderHosts;
}

/** The `owner/name` of a github.com URL, as written, or null when it is not one. Pure. */
export function githubFullName(repoUrl: string, hosts: GitProviderHosts): string | null {
	const resolved = resolveGitProvider(repoUrl, hosts);
	if (!resolved.ok || resolved.provider !== "github") return null;
	const name = githubRepoName(repoUrl);
	return name ? `${name.owner}/${name.name}` : null;
}

/** Decides {@link GitHubRepoReach} from what was read. Pure. */
export function decideGitHubRepoReach(input: GitHubRepoReachInput): GitHubRepoReach {
	const fullName = githubFullName(input.repoUrl, input.hosts);
	if (fullName === null || !input.appConfigured) return { ok: true };
	const active = input.installations.filter((i) => i.status === "active");
	if (active.length > 0) {
		return input.covered.has(fullName.toLowerCase())
			? { ok: true }
			: { ok: false, reason: "not_covered", fullName, accountLogin: active[0]?.account_login ?? null };
	}
	if (input.oauthRepoFallback) return { ok: true };
	const suspended = input.installations.find((i) => i.status === "suspended");
	if (suspended) return { ok: false, reason: "suspended", fullName, accountLogin: suspended.account_login };
	if (input.pendingRequest) {
		return { ok: false, reason: "pending_owner", fullName, accountLogin: input.pendingRequest.accountLogin };
	}
	return { ok: false, reason: "not_installed", fullName, accountLogin: null };
}

/** Whether an active installation of the org lists `fullName` (compared without regard to case). */
export async function activeInstallationCovers(
	actor: { userId: string; orgId: string },
	fullName: string,
): Promise<boolean> {
	const rows = await withActorScope(actor, (tx) =>
		tx
			.select({ id: gitInstallationRepos.id })
			.from(gitInstallationRepos)
			.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
			.where(
				and(
					eq(gitInstallations.org_id, actor.orgId),
					eq(gitInstallations.status, "active"),
					isNull(gitInstallationRepos.removed_at),
					sql`lower(${gitInstallationRepos.full_name}) = ${fullName.toLowerCase()}`,
				),
			)
			.limit(1),
	);
	return rows.length > 0;
}
