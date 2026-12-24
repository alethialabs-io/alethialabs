// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bitbucket Cloud half of the bot credential (#9434): a private OAuth consumer of the customer's
// workspace, with only the Repositories: Read permission. The console holds its key and secret and
// mints an access token per request with the client credentials grant
// (`POST https://bitbucket.org/site/oauth2/access_token`, `grant_type=client_credentials`). Bitbucket
// issues it for the consumer's app user, not for a person, and it lives two hours; there is no refresh
// token to keep.
//
// Why not a repository access token: those are created in Bitbucket's settings pages only and have no
// documented API to create or rotate one, so the console could not keep one short-lived. A consumer's
// token is the shortest-lived credential Bitbucket lets a control plane mint. Its scope is the
// workspace's repositories (read), not one repository; the save refuses a consumer with any wider
// permission.
//
// Nothing here logs a token or the consumer secret.

import type { FetchLike } from "./gitlab";

/** Bitbucket Cloud's OAuth token endpoint. */
const TOKEN_URL = "https://bitbucket.org/site/oauth2/access_token";
/** Bitbucket Cloud's REST API. */
const API_BASE = "https://api.bitbucket.org/2.0";
/** Bound on one Bitbucket request. */
const BITBUCKET_TIMEOUT_MS = 15_000;
/** The lifetime assumed when Bitbucket's answer names none: its documented two hours. */
const DEFAULT_EXPIRES_IN_SECONDS = 7200;

/** The username Bitbucket requires with an access token over HTTPS. */
export const BITBUCKET_TOKEN_USERNAME = "x-token-auth";

/** The only scope a Bitbucket bot consumer may hold. */
export const BITBUCKET_ALLOWED_SCOPES = ["repository"] as const;

/** A minted Bitbucket access token. */
export interface BitbucketMintedToken {
	token: string;
	expiresAt: Date;
	scopes: string[];
}

/** Why a Bitbucket call did not succeed. */
export type BitbucketFailureReason =
	/** The consumer key or secret was refused, or the consumer was deleted. */
	| "revoked"
	/** The token cannot read the named workspace. */
	| "not_found"
	/** 429, 5xx or no answer. */
	| "unavailable"
	| "failed";

/** The answer of a Bitbucket call. */
export type BitbucketResult<T> = { ok: true; value: T } | { ok: false; reason: BitbucketFailureReason; message: string };

/**
 * Why `scopes` is not exactly Repositories: Read, as a sentence, or null when it is. Any other scope
 * (write, admin, pull requests, pipelines, …) would put more than read access into a cluster.
 */
export function bitbucketScopeProblem(scopes: readonly string[]): string | null {
	const allowed: readonly string[] = BITBUCKET_ALLOWED_SCOPES;
	const extra = scopes.filter((s) => !allowed.includes(s));
	if (scopes.includes("repository") && extra.length === 0) return null;
	if (!scopes.includes("repository")) {
		return "The Bitbucket OAuth consumer must have the Repositories: Read permission.";
	}
	return `The Bitbucket OAuth consumer must have only the Repositories: Read permission; it also has ${extra.join(", ")}, which Alethia does not accept.`;
}

/** The scopes of a token answer: Bitbucket sends `scopes` and, since 2026, `scope`; both are space-separated. */
function answerScopes(body: object): string[] {
	const raw =
		"scope" in body && typeof body.scope === "string"
			? body.scope
			: "scopes" in body && typeof body.scopes === "string"
				? body.scopes
				: "";
	return raw.split(/[\s,]+/).filter((s) => s.length > 0);
}

/** Sends one request, mapping a thrown fetch to `null` (no answer). */
async function send(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Response | null> {
	try {
		return await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(BITBUCKET_TIMEOUT_MS) });
	} catch {
		return null;
	}
}

/**
 * Mints an access token for the consumer `clientId`/`clientSecret` with the client credentials grant.
 * A 400 or 401 means Bitbucket refused the consumer itself (wrong key or secret, consumer deleted, or
 * not a private consumer), which only the customer can fix.
 */
export async function mintBitbucketToken(
	input: { clientId: string; clientSecret: string; now?: Date },
	fetchImpl: FetchLike = fetch,
): Promise<BitbucketResult<BitbucketMintedToken>> {
	const basic = Buffer.from(`${input.clientId}:${input.clientSecret}`, "utf8").toString("base64");
	const res = await send(fetchImpl, TOKEN_URL, {
		method: "POST",
		headers: {
			authorization: `Basic ${basic}`,
			"content-type": "application/x-www-form-urlencoded",
			accept: "application/json",
		},
		body: "grant_type=client_credentials",
	});
	if (res === null || res.status === 429 || res.status >= 500) {
		return { ok: false, reason: "unavailable", message: "Bitbucket did not answer. Try again in a few minutes." };
	}
	if (res.status === 400 || res.status === 401 || res.status === 403) {
		return {
			ok: false,
			reason: "revoked",
			message:
				"Bitbucket refused the OAuth consumer. Check the key and secret, and that the consumer is marked as a private consumer.",
		};
	}
	if (!res.ok) return { ok: false, reason: "failed", message: "Bitbucket issued no access token." };
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { ok: false, reason: "failed", message: "Bitbucket issued no access token." };
	}
	if (typeof body !== "object" || body === null || !("access_token" in body) || typeof body.access_token !== "string" || !body.access_token) {
		return { ok: false, reason: "failed", message: "Bitbucket issued no access token." };
	}
	const expiresIn =
		"expires_in" in body && typeof body.expires_in === "number" && body.expires_in > 0
			? body.expires_in
			: DEFAULT_EXPIRES_IN_SECONDS;
	const now = input.now ?? new Date();
	return {
		ok: true,
		value: {
			token: body.access_token,
			expiresAt: new Date(now.getTime() + expiresIn * 1000),
			scopes: answerScopes(body),
		},
	};
}

/** Whether `body` is a repository page holding a private repository of `workspace`. */
function holdsPrivateRepositoryOf(body: unknown, workspace: string): boolean {
	if (typeof body !== "object" || body === null || !("values" in body) || !Array.isArray(body.values)) return false;
	const prefix = `${workspace.toLowerCase()}/`;
	return body.values.some(
		(repo: unknown) =>
			typeof repo === "object" &&
			repo !== null &&
			"is_private" in repo &&
			repo.is_private === true &&
			"full_name" in repo &&
			typeof repo.full_name === "string" &&
			repo.full_name.toLowerCase().startsWith(prefix),
	);
}

/**
 * Proves the consumer behind `token` belongs to `workspace`: the token must be able to see a PRIVATE
 * repository of it (`GET /repositories/{workspace}?q=is_private=true`). Listing a workspace's
 * repositories alone proves nothing — Bitbucket answers that for any workspace with its public ones,
 * to anyone — but a private repository is visible only to a member, so a consumer of another
 * workspace sees none. A workspace whose repositories are all public needs no bot credential, so it
 * is refused too, with a sentence that says so.
 */
export async function checkBitbucketWorkspace(
	input: { token: string; workspace: string },
	fetchImpl: FetchLike = fetch,
): Promise<BitbucketResult<true>> {
	const query = new URLSearchParams({ q: "is_private=true", pagelen: "1" });
	const res = await send(fetchImpl, `${API_BASE}/repositories/${encodeURIComponent(input.workspace)}?${query.toString()}`, {
		method: "GET",
		headers: { authorization: `Bearer ${input.token}`, accept: "application/json" },
	});
	if (res === null || res.status === 429 || res.status >= 500) {
		return { ok: false, reason: "unavailable", message: "Bitbucket did not answer. Try again in a few minutes." };
	}
	if (res.status === 401) {
		return { ok: false, reason: "revoked", message: "Bitbucket refused the access token it had just issued." };
	}
	const notMember: BitbucketResult<true> = {
		ok: false,
		reason: "not_found",
		message: `The OAuth consumer cannot read any private repository of the Bitbucket workspace ${input.workspace}, so Alethia cannot confirm it belongs to that workspace. Create the consumer in that workspace's settings. A workspace whose repositories are all public needs no bot credential.`,
	};
	if (res.status === 403 || res.status === 404) return notMember;
	if (!res.ok) return { ok: false, reason: "failed", message: "Bitbucket did not confirm the workspace." };
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { ok: false, reason: "failed", message: "Bitbucket did not confirm the workspace." };
	}
	return holdsPrivateRepositoryOf(body, input.workspace) ? { ok: true, value: true } : notMember;
}
