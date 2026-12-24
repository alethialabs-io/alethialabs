// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitLab half of the bot credential (#9434): a group or project access token, which GitLab backs
// with a bot user rather than a person, holding exactly `read_repository` (what ArgoCD needs) and
// `self_rotate` (what lets the console replace it without any broader token).
//
// The console rotates the token itself with GitLab's self-rotation endpoint
// (`POST /groups/:id/access_tokens/self/rotate`, `POST /projects/:id/access_tokens/self/rotate`).
// Rotation revokes the token it was called with at once and answers a new one; calling it again with
// a revoked token makes GitLab revoke the whole token family. That is a property worth keeping: a copy
// taken from a cluster and rotated by someone else is killed the next time the console rotates.
//
// Nothing here logs a token.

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

/** Whether a credential is a group's or a project's access token. */
export type GitlabTokenOwner = "group" | "project";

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
			return `GitLab found no ${owner} ${path} that this token belongs to. Check the path, and that the token is an access token of that ${owner}.`;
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

/**
 * Rotates the access token `token` of the group or project at `path` (`POST .../access_tokens/self/
 * rotate`), asking for a new token valid until `expiresOn`. On success the token sent is revoked and
 * the answer holds its replacement: the caller must store it before doing anything else.
 */
export async function rotateGitlabToken(
	input: { gitlabBaseUrl: string; owner: GitlabTokenOwner; path: string; token: string; expiresOn: string },
	fetchImpl: FetchLike = fetch,
): Promise<GitlabResult<GitlabRotatedToken>> {
	const collection = input.owner === "group" ? "groups" : "projects";
	const url = `${gitlabApiBase(input.gitlabBaseUrl)}/${collection}/${encodeURIComponent(input.path)}/access_tokens/self/rotate`;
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
