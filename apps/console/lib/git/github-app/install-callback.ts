// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the install callback DOES, apart from HTTP (spec §4.5). The route
// (app/api/git/github/callback/route.ts) authenticates the person and checks their permission; this
// decides whether the installation in the query may be bound to their org, and binds it.
//
// The order is the security argument, so it is fixed here:
//   1. the `state` is the one this person started for this org (install-state.ts);
//   2. an install that is only a REQUEST (`setup_action=request`, an organization member asking its
//      owner) stops here as `pending_owner`: GitHub has created no installation yet, so there is
//      nothing to verify or bind — the owner's approval arrives later as an `installation` event. The
//      request is RECORDED for the org (install-requests.ts), matched to GitHub's record of it when the
//      callback carries a `code` naming the requester; matching failing never fails the callback;
//   3. the `code` is exchanged for a user token, and the installation must be one that token's user
//      can see on GitHub — an `installation_id` typed into the URL is otherwise anyone's;
//   4. only then is the installation read as the App, its repositories listed, and the binding
//      written, which refuses an installation already bound to another org.

import type { FetchLike } from "./api";
import { getInstallation, isGitHubId, listInstallationRepositories } from "./app-client";
import { type BindingActor, type BindingResult, bindInstallation } from "./binding";
import { type GitHubAppCredentials, loadAppCredentials } from "./credentials";
import {
	type GitHubInstallRequest,
	getAuthenticatedUser,
	listInstallRequests,
	newestRequestBy,
	recordInstallRequest,
	resolveInstallRequestsForOrg,
} from "./install-requests";
import { type PendingInstall, parseInstallReturnTo, pendingInstallProblem } from "./install-state";
import { exchangeUserCode, userCanSeeInstallation } from "./user-client";

/**
 * How a callback ended. Each is a value the route turns into a redirect the connect page (GIT-G3)
 * renders; none carries anything from GitHub.
 *
 *   - `bound`                    — the installation is bound to the org, now or already.
 *   - `pending_owner`            — the install is a request waiting for an organization owner.
 *   - `state_invalid`            — no matching, unexpired install was started by this person here.
 *   - `bad_request`              — the query does not carry an installation id and a code.
 *   - `not_configured`           — this console has no GitHub App.
 *   - `user_not_verified`        — GitHub did not accept the code.
 *   - `installation_not_visible` — the signed-in GitHub user cannot see that installation.
 *   - `bound_to_another_org`     — the installation is already bound to a different org.
 *   - `unsupported_account`      — the installation is on an account that is neither a user nor an
 *                                  organization (an enterprise), which the App does not serve.
 *   - `github_unavailable`       — GitHub could not be asked; trying again may work.
 */
export type InstallCallbackOutcome =
	| "bound"
	| "pending_owner"
	| "state_invalid"
	| "bad_request"
	| "not_configured"
	| "user_not_verified"
	| "installation_not_visible"
	| "bound_to_another_org"
	| "unsupported_account"
	| "github_unavailable";

/** The parts of the callback URL this reads. */
export interface InstallCallbackQuery {
	state: string | null;
	code: string | null;
	installationId: string | null;
	setupAction: string | null;
}

/** What the callback can be given instead of the real thing, for a test. */
export interface InstallCallbackDeps {
	fetchImpl?: FetchLike;
	loadApp?: () => Promise<GitHubAppCredentials | null>;
	bind?: typeof bindInstallation;
	recordRequest?: typeof recordInstallRequest;
	resolveRequests?: typeof resolveInstallRequestsForOrg;
	now?: Date;
}

/** Reads the callback's query parameters. */
export function readInstallCallbackQuery(params: URLSearchParams): InstallCallbackQuery {
	return {
		state: params.get("state"),
		code: params.get("code"),
		installationId: params.get("installation_id"),
		setupAction: params.get("setup_action"),
	};
}

/**
 * Runs the callback for `actor` (already authorized by the route) and returns how it ended. Throws
 * only for a bug or a database failure; every refusal GitHub or the binding can produce is an outcome.
 */
export async function completeInstallCallback(
	query: InstallCallbackQuery,
	pending: PendingInstall | null,
	actor: BindingActor,
	deps: InstallCallbackDeps = {},
): Promise<{ outcome: InstallCallbackOutcome; gitInstallationId?: string }> {
	if (pendingInstallProblem(pending, query.state, actor, deps.now) !== null) {
		return { outcome: "state_invalid" };
	}
	if (query.setupAction === "request") {
		const app = await (deps.loadApp ?? loadAppCredentials)();
		if (!app) return { outcome: "not_configured" };
		const matched = query.code ? await matchInstallRequest(app, query.code, deps.fetchImpl) : null;
		await (deps.recordRequest ?? recordInstallRequest)(actor, app.registrationId, matched, deps.now);
		return { outcome: "pending_owner" };
	}
	if (query.installationId === null || !isGitHubId(query.installationId) || !query.code) {
		return { outcome: "bad_request" };
	}
	const installationId = query.installationId;

	const app = await (deps.loadApp ?? loadAppCredentials)();
	if (!app) return { outcome: "not_configured" };

	const userToken = await exchangeUserCode(app, query.code, deps.fetchImpl);
	if (!userToken.ok) {
		return { outcome: userToken.reason === "permission_denied" ? "user_not_verified" : "github_unavailable" };
	}
	const visible = await userCanSeeInstallation(app, userToken.value, installationId, deps.fetchImpl);
	if (!visible.ok) {
		return { outcome: visible.reason === "permission_denied" ? "user_not_verified" : "github_unavailable" };
	}
	if (!visible.value) return { outcome: "installation_not_visible" };

	const installation = await getInstallation(app, installationId, deps.fetchImpl);
	if (!installation.ok) {
		// The user can see it but the App cannot read it: it belongs to a different App.
		if (installation.reason === "not_found") return { outcome: "installation_not_visible" };
		if (installation.reason === "unsupported") return { outcome: "unsupported_account" };
		return { outcome: "github_unavailable" };
	}
	const repositories = await listInstallationRepositories(app, installationId, deps.fetchImpl);
	if (!repositories.ok) return { outcome: "github_unavailable" };

	const bound: BindingResult = await (deps.bind ?? bindInstallation)({
		actor,
		registrationId: app.registrationId,
		installation: installation.value,
		repositories: repositories.value,
	});
	if (!bound.ok) return { outcome: "bound_to_another_org" };
	await (deps.resolveRequests ?? resolveInstallRequestsForOrg)(actor, app.registrationId, deps.now);
	return { outcome: "bound", gitInstallationId: bound.gitInstallationId };
}

/**
 * GitHub's record of the request the person behind `code` just made: the newest pending request for
 * the App whose requester is that GitHub user. Null when the code is not accepted, GitHub cannot be
 * asked, or that user has no pending request — the request is then stored unmatched, never matched to
 * someone else's.
 */
async function matchInstallRequest(
	app: GitHubAppCredentials,
	code: string,
	fetchImpl?: FetchLike,
): Promise<GitHubInstallRequest | null> {
	const userToken = await exchangeUserCode(app, code, fetchImpl);
	if (!userToken.ok) return null;
	const user = await getAuthenticatedUser(app, userToken.value, fetchImpl);
	if (!user.ok) return null;
	const requests = await listInstallRequests(app, fetchImpl);
	if (!requests.ok) return null;
	return newestRequestBy(requests.value, user.value.id);
}

/**
 * Where a person lands after the install flow when the install did not say where it started. The
 * dashboard is the one console page every person can reach without an org in the address.
 */
export const INSTALL_RETURN_PATH = "/dashboard";

/**
 * The relative `Location` for an outcome: the page the install started from (`returnTo`, an allowed
 * return path — install-state.ts `parseInstallReturnTo`, re-checked here) or the dashboard, carrying
 * `github_app=<outcome>`. Relative, because the request host is internal behind the tunnel.
 */
export function installReturnLocation(
	outcome: InstallCallbackOutcome | "forbidden",
	returnTo: string | null = null,
): string {
	return `${parseInstallReturnTo(returnTo) ?? INSTALL_RETURN_PATH}?github_app=${outcome}`;
}
