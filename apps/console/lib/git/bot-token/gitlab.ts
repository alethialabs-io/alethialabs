// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitLab half of the bot credential (#9434): a token holding exactly `read_repository` (what ArgoCD
// needs) and `self_rotate` (what lets the console replace it without any broader token). Two sources:
//   - a group or project access token, which GitLab backs with a bot user rather than a person. On
//     gitlab.com these need Premium;
//   - the personal access token of a DEDICATED bot user: a GitLab account the customer creates for
//     Alethia alone and gives Reporter access. Every tier has these, so it is the gitlab.com Free path.
//     Before saving one, the console checks the account through the saving person's own GitLab link
//     ({@link checkGitlabBotAccount}): the token's own scopes cannot read who it belongs to.
//
// The console rotates the token itself with GitLab's self-rotation endpoint
// (`POST /groups/:id/access_tokens/self/rotate`, `POST /projects/:id/access_tokens/self/rotate`,
// `POST /personal_access_tokens/self/rotate`).
// Rotation revokes the token it was called with at once and answers a new one; calling it again with
// a revoked token makes GitLab revoke the whole token family. That is a property worth keeping: a copy
// taken from a cluster and rotated by someone else is killed the next time the console rotates.
//
// Nothing here logs a token.

import type { GitBotTokenKind } from "@/lib/db/schema";

/** The scopes a GitLab bot token must hold, and the only ones it may. */
export const GITLAB_REQUIRED_SCOPES = ["read_repository", "self_rotate"] as const;

/** How long each rotated token is valid for, in days: the ceiling if the console stops rotating. */
export const GITLAB_TOKEN_LIFETIME_DAYS = 7;

/** The username sent with a GitLab access token over HTTPS. GitLab accepts any non-blank one. */
export const GITLAB_TOKEN_USERNAME = "oauth2";

/** A token GitLab answered on rotation. */
export interface GitlabRotatedToken {
	token: string;
	tokenId: string;
	/** The start (00:00 UTC) of the expiry date GitLab returned: the earliest the token may stop working. */
	expiresAt: Date;
	scopes: string[];
}

/** Why a GitLab call did not succeed, in the terms the mint and the save act on. */
export type GitlabFailureReason =
	/** 401: the token does not exist, expired or was revoked. Only a new token fixes it. */
	| "revoked"
	/** 403: the token may not rotate itself (no `self_rotate` scope). */
	| "forbidden"
	/** 404/405: the group or project does not exist, or the token is not one of its access tokens. */
	| "not_found"
	/** 429, 5xx or no answer: try again later. */
	| "unavailable"
	/** Anything else, including an answer that is not a rotated token. */
	| "failed";

/** The answer of a GitLab call. */
export type GitlabResult<T> = { ok: true; value: T } | { ok: false; reason: GitlabFailureReason; message: string };

/** The fetch the client uses; a test passes its own. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Bound on one GitLab request. */
const GITLAB_TIMEOUT_MS = 15_000;

/**
 * Whose token a credential holds: a group's or a project's access token, or the personal access token
 * of a dedicated bot user (`user`).
 */
export type GitlabTokenOwner = "group" | "project" | "user";

/** The stored kind of a GitLab credential whose token belongs to `owner`. */
export function gitlabKindFor(owner: GitlabTokenOwner): GitBotTokenKind {
	if (owner === "group") return "gitlab_group_token";
	if (owner === "project") return "gitlab_project_token";
	return "gitlab_personal_token";
}

/**
 * Whose token a stored GitLab credential holds: the inverse of {@link gitlabKindFor}. Never called
 * with the Bitbucket kind (the mint reaches it only for a GitLab credential).
 */
export function gitlabOwnerFor(kind: GitBotTokenKind): GitlabTokenOwner {
	if (kind === "gitlab_group_token") return "group";
	if (kind === "gitlab_project_token") return "project";
	return "user";
}

/** GitLab's access levels the bot-user check reads (`access_level` of a member). */
export const GITLAB_ACCESS_LEVEL = { guest: 10, reporter: 20, developer: 30, maintainer: 40, owner: 50 } as const;

/** The API base of a GitLab instance: `<base URL>/api/v4`, trailing slashes dropped. */
export function gitlabApiBase(gitlabBaseUrl: string): string {
	return `${gitlabBaseUrl.trim().replace(/\/+$/, "")}/api/v4`;
}

/** The `YYYY-MM-DD` date `days` days after `now`, in UTC: what GitLab's `expires_at` takes. */
export function gitlabExpiryDate(now: Date, days: number = GITLAB_TOKEN_LIFETIME_DAYS): string {
	return new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Why `scopes` is not exactly {@link GITLAB_REQUIRED_SCOPES}, as a sentence, or null when it is. A
 * missing scope cannot read or cannot rotate; any other scope would put more than read access into a
 * cluster, so it is refused rather than tolerated.
 */
export function gitlabScopeProblem(scopes: readonly string[]): string | null {
	const required: readonly string[] = GITLAB_REQUIRED_SCOPES;
	const missing = required.filter((s) => !scopes.includes(s));
	const extra = scopes.filter((s) => !required.includes(s));
	if (missing.length === 0 && extra.length === 0) return null;
	const parts: string[] = [];
	if (missing.length > 0) parts.push(`it is missing ${missing.join(", ")}`);
	if (extra.length > 0) parts.push(`it also has ${extra.join(", ")}, which Alethia does not accept`);
	return `The GitLab token must have exactly the read_repository and self_rotate scopes: ${parts.join(" and ")}.`;
}

/** Maps a GitLab HTTP status to a failure reason. */
function reasonFor(status: number): GitlabFailureReason {
	if (status === 401) return "revoked";
	if (status === 403) return "forbidden";
	if (status === 404 || status === 405) return "not_found";
	if (status === 429 || status >= 500) return "unavailable";
	return "failed";
}

/** The sentence for a failure reason. Says what to do, never echoes GitLab's body. */
function messageFor(reason: GitlabFailureReason, owner: GitlabTokenOwner, path: string): string {
	switch (reason) {
		case "revoked":
			return "GitLab refused the token: it was revoked, expired or never existed. Create a new access token and save it again.";
		case "forbidden":
			return "GitLab refused to let the token rotate itself. Create the token with the read_repository and self_rotate scopes.";
		case "not_found":
			return owner === "user"
				? "GitLab says this is not a personal access token. For a group or project access token, choose Group or Project instead."
				: `GitLab found no ${owner} ${path} that this token belongs to. Check the path, and that the token is an access token of that ${owner}.`;
		case "unavailable":
			return "GitLab did not answer. Try again in a few minutes.";
		default:
			return "GitLab did not rotate the token.";
	}
}

/** Reads a string or number field as a string; null when it is neither. */
function idString(value: unknown): string | null {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return null;
}

/** The self-rotation URL of a token of `owner`: the group's, the project's, or the personal one. */
export function gitlabRotateUrl(gitlabBaseUrl: string, owner: GitlabTokenOwner, path: string): string {
	const base = gitlabApiBase(gitlabBaseUrl);
	if (owner === "user") return `${base}/personal_access_tokens/self/rotate`;
	const collection = owner === "group" ? "groups" : "projects";
	return `${base}/${collection}/${encodeURIComponent(path)}/access_tokens/self/rotate`;
}

/**
 * Rotates the access token `token` of the group or project at `path` (`POST .../access_tokens/self/
 * rotate`), or a bot user's personal access token (`POST /personal_access_tokens/self/rotate`; `path`
 * is then only named in messages), asking for a new token valid until `expiresOn`. On success the
 * token sent is revoked and the answer holds its replacement: the caller must store it before doing
 * anything else.
 */
export async function rotateGitlabToken(
	input: { gitlabBaseUrl: string; owner: GitlabTokenOwner; path: string; token: string; expiresOn: string },
	fetchImpl: FetchLike = fetch,
): Promise<GitlabResult<GitlabRotatedToken>> {
	const url = gitlabRotateUrl(input.gitlabBaseUrl, input.owner, input.path);
	let res: Response;
	try {
		res = await fetchImpl(url, {
			method: "POST",
			headers: { "PRIVATE-TOKEN": input.token, "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ expires_at: input.expiresOn }),
			redirect: "error",
			signal: AbortSignal.timeout(GITLAB_TIMEOUT_MS),
		});
	} catch {
		return { ok: false, reason: "unavailable", message: messageFor("unavailable", input.owner, input.path) };
	}
	if (!res.ok) {
		const reason = reasonFor(res.status);
		return { ok: false, reason, message: messageFor(reason, input.owner, input.path) };
	}
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { ok: false, reason: "failed", message: messageFor("failed", input.owner, input.path) };
	}
	if (typeof body !== "object" || body === null) {
		return { ok: false, reason: "failed", message: messageFor("failed", input.owner, input.path) };
	}
	const token = "token" in body && typeof body.token === "string" ? body.token : "";
	const tokenId = "id" in body ? idString(body.id) : null;
	const expires = "expires_at" in body && typeof body.expires_at === "string" ? body.expires_at : "";
	const scopes =
		"scopes" in body && Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === "string") : [];
	const expiresAt = /^\d{4}-\d{2}-\d{2}$/.test(expires) ? new Date(`${expires}T00:00:00Z`) : null;
	if (!token || tokenId === null || expiresAt === null || Number.isNaN(expiresAt.getTime())) {
		return { ok: false, reason: "failed", message: messageFor("failed", input.owner, input.path) };
	}
	return { ok: true, value: { token, tokenId, expiresAt, scopes } };
}

/**
 * Revokes the token it is called with (`DELETE /personal_access_tokens/self`, which GitLab serves for
 * a group or project access token too, as it backs them with a bot user's personal access token).
 * Best effort: used to discard a token the console just rotated and then refused, and the token of a
 * credential removed or replaced (./store.ts). Answers whether GitLab confirmed it.
 */
export async function revokeGitlabTokenSelf(
	input: { gitlabBaseUrl: string; token: string },
	fetchImpl: FetchLike = fetch,
): Promise<boolean> {
	try {
		const res = await fetchImpl(`${gitlabApiBase(input.gitlabBaseUrl)}/personal_access_tokens/self`, {
			method: "DELETE",
			headers: { "PRIVATE-TOKEN": input.token },
			redirect: "error",
			signal: AbortSignal.timeout(GITLAB_TIMEOUT_MS),
		});
		return res.status === 204 || res.ok;
	} catch {
		return false;
	}
}

/**
 * How a GET authenticates: an access token in `PRIVATE-TOKEN`, or a person's OAuth token as a bearer
 * (GitLab reads an OAuth token only from `Authorization`).
 */
type GitlabAuth = { privateToken: string } | { bearer: string };

/** One GET against the GitLab API: its status and JSON body, or null when GitLab did not answer. */
async function gitlabGet(url: string, auth: GitlabAuth, fetchImpl: FetchLike): Promise<{ status: number; body: unknown } | null> {
	const credential: Record<string, string> =
		"privateToken" in auth ? { "PRIVATE-TOKEN": auth.privateToken } : { authorization: `Bearer ${auth.bearer}` };
	let res: Response;
	try {
		res = await fetchImpl(url, {
			method: "GET",
			headers: { ...credential, accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(GITLAB_TIMEOUT_MS),
		});
	} catch {
		return null;
	}
	let body: unknown = null;
	try {
		body = await res.json();
	} catch {
		body = null;
	}
	return { status: res.status, body };
}

/** Reads field `key` of a JSON object, or undefined when `body` is not one or lacks it. */
function field(body: unknown, key: string): unknown {
	if (typeof body !== "object" || body === null || !(key in body)) return undefined;
	return Object.entries(body).find(([k]) => k === key)?.[1];
}

/** What GitLab says about the personal access token it is called with. */
export interface GitlabTokenSelf {
	tokenId: string;
	/** The id of the user the token belongs to. */
	userId: string;
	scopes: string[];
}

/**
 * Reads the token it is called with (`GET /personal_access_tokens/self`): its id, its user and its
 * scopes. Changes nothing, so a token refused here still works and the person is told so. GitLab
 * serves this for any personal access token, whatever its scopes.
 */
export async function inspectGitlabTokenSelf(
	input: { gitlabBaseUrl: string; token: string },
	fetchImpl: FetchLike = fetch,
): Promise<GitlabResult<GitlabTokenSelf>> {
	const res = await gitlabGet(`${gitlabApiBase(input.gitlabBaseUrl)}/personal_access_tokens/self`, { privateToken: input.token }, fetchImpl);
	if (res === null) return { ok: false, reason: "unavailable", message: messageFor("unavailable", "user", "") };
	if (res.status < 200 || res.status >= 300) {
		const reason = reasonFor(res.status);
		const message =
			reason === "forbidden" || reason === "not_found"
				? "GitLab would not describe this token. Paste a personal access token of the bot account."
				: messageFor(reason, "user", "");
		return { ok: false, reason, message };
	}
	const tokenId = idString(field(res.body, "id"));
	const userId = idString(field(res.body, "user_id"));
	const rawScopes = field(res.body, "scopes");
	const scopes = Array.isArray(rawScopes) ? rawScopes.filter((s): s is string => typeof s === "string") : [];
	const active = field(res.body, "active");
	if (tokenId === null || userId === null) {
		return { ok: false, reason: "failed", message: "GitLab did not describe the token." };
	}
	if (active === false) return { ok: false, reason: "revoked", message: messageFor("revoked", "user", "") };
	return { ok: true, value: { tokenId, userId, scopes } };
}

/** Why a bot account was refused, or that the check could not run. */
export type GitlabBotAccountFailure =
	/** The account is not one Alethia accepts as a dedicated bot (see {@link checkGitlabBotAccount}). */
	| "refused"
	/** The saving person's own GitLab link was refused: they must reconnect. */
	| "checker_revoked"
	/** The bot account cannot read the namespace, or the person cannot see it. */
	| "not_found"
	| "unavailable"
	| "failed";

/** The answer of {@link checkGitlabBotAccount}. */
export type GitlabBotAccountResult =
	| { ok: true; value: { username: string; accessLevel: number } }
	| { ok: false; reason: GitlabBotAccountFailure; message: string };

/**
 * Checks that the user `botUserId` looks like a DEDICATED bot account for `path`, through the saving
 * person's own GitLab OAuth token (`checkerToken`, which holds `read_api` and `read_user`): a bot
 * token's own scopes cannot read users or members. Refused when the account:
 *   - is the saving person's own account (their token is not a bot's);
 *   - is an administrator of the GitLab instance, or not active;
 *   - holds Maintainer or Owner in `path` — more than reading needs, which is what a person who runs
 *     the group holds; or holds less than Reporter, which cannot read a private repository.
 * `path` is tried as a group, then as a project; membership includes what is inherited from parents.
 * GitLab shows `is_admin` only to administrators, so the admin check binds when the saving person is
 * one; the role check binds always.
 */
export async function checkGitlabBotAccount(
	input: { gitlabBaseUrl: string; checkerToken: string; botUserId: string; path: string },
	fetchImpl: FetchLike = fetch,
): Promise<GitlabBotAccountResult> {
	const base = gitlabApiBase(input.gitlabBaseUrl);
	const unavailable: GitlabBotAccountResult = {
		ok: false,
		reason: "unavailable",
		message: "GitLab did not answer. Try again in a few minutes.",
	};
	const checkerRefused: GitlabBotAccountResult = {
		ok: false,
		reason: "checker_revoked",
		message: "Your own GitLab connection was refused. Reconnect GitLab on this page, then save the bot token again.",
	};

	const me = await gitlabGet(`${base}/user`, { bearer: input.checkerToken }, fetchImpl);
	if (me === null || me.status === 429 || me.status >= 500) return unavailable;
	if (me.status === 401 || me.status === 403) return checkerRefused;
	if (me.status !== 200) return { ok: false, reason: "failed", message: "GitLab did not describe your own account." };
	if (idString(field(me.body, "id")) === input.botUserId) {
		return {
			ok: false,
			reason: "refused",
			message:
				"This token belongs to your own GitLab account. Create a separate GitLab account used only by Alethia, give it Reporter access, and paste that account's token.",
		};
	}

	const bot = await gitlabGet(`${base}/users/${encodeURIComponent(input.botUserId)}`, { bearer: input.checkerToken }, fetchImpl);
	if (bot === null || bot.status === 429 || bot.status >= 500) return unavailable;
	if (bot.status === 401) return checkerRefused;
	if (bot.status !== 200) return { ok: false, reason: "failed", message: "GitLab did not describe the token's account." };
	const username = typeof field(bot.body, "username") === "string" ? String(field(bot.body, "username")) : input.botUserId;
	if (field(bot.body, "is_admin") === true) {
		return {
			ok: false,
			reason: "refused",
			message: `The token belongs to ${username}, an administrator of this GitLab. Use a dedicated account with Reporter access instead.`,
		};
	}
	const state = field(bot.body, "state");
	if (typeof state === "string" && state !== "active") {
		return { ok: false, reason: "refused", message: `The token's account ${username} is ${state} in GitLab.` };
	}

	let accessLevel: number | null = null;
	for (const collection of ["groups", "projects"]) {
		const member = await gitlabGet(
			`${base}/${collection}/${encodeURIComponent(input.path)}/members/all/${encodeURIComponent(input.botUserId)}`,
			{ bearer: input.checkerToken },
			fetchImpl,
		);
		if (member === null || member.status === 429 || member.status >= 500) return unavailable;
		if (member.status === 401) return checkerRefused;
		if (member.status === 200) {
			const level = field(member.body, "access_level");
			accessLevel = typeof level === "number" ? level : null;
			break;
		}
	}
	if (accessLevel === null) {
		return {
			ok: false,
			reason: "not_found",
			message: `${username} is not a member of ${input.path}, or you cannot see ${input.path}. Add the bot account to the group or project with the Reporter role.`,
		};
	}
	if (accessLevel >= GITLAB_ACCESS_LEVEL.maintainer) {
		return {
			ok: false,
			reason: "refused",
			message: `${username} is a Maintainer or Owner of ${input.path}. Alethia accepts only a dedicated bot account with the Reporter role (Developer at most), never the account of a person who runs the group.`,
		};
	}
	if (accessLevel < GITLAB_ACCESS_LEVEL.reporter) {
		return {
			ok: false,
			reason: "refused",
			message: `${username} is only a Guest of ${input.path}, which cannot read its repositories. Give it the Reporter role.`,
		};
	}
	return { ok: true, value: { username, accessLevel } };
}
