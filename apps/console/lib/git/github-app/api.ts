// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One GitHub REST call, with its outcome mapped onto the GitProvider contract's closed set of
// refusals (lib/git/provider/git-provider.ts). Every App call in lib/git/github-app/** goes through
// `githubRequest`, so the mapping is decided once.
//
// A token is sent in the Authorization header only: never in a URL, never logged, never copied into
// a failure. A failure's message carries the method, the path and the HTTP status — not GitHub's
// response body, which is not ours to forward and can echo the request.

import type { z } from "zod";
import { type GitProviderResult, gitFailure, gitOk } from "@/lib/git/provider/git-provider";

/** How long one GitHub call may take before it is abandoned and reported `unavailable`. */
export const GITHUB_CALL_TIMEOUT_MS = 15_000;

/** The REST API version every call pins (https://docs.github.com/en/rest/about-the-rest-api/api-versions). */
export const GITHUB_API_VERSION = "2022-11-28";

/** The `fetch` a call uses. Injectable, so a test answers for GitHub without a network. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * One request. `auth` is the credential and how it is presented: an App JWT and a user token are
 * both bearer tokens, an installation token too. `body` is sent as JSON.
 */
export interface GitHubRequest<T> {
	method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
	url: string;
	token: string;
	body?: unknown;
	schema: z.ZodType<T>;
	fetchImpl?: FetchLike;
}

/** The seconds a rate-limited response asks the caller to wait, when it says. */
function retryAfterSeconds(res: Response): number | undefined {
	const retryAfter = Number(res.headers.get("retry-after"));
	if (Number.isInteger(retryAfter) && retryAfter > 0) return retryAfter;
	const reset = Number(res.headers.get("x-ratelimit-reset"));
	if (Number.isInteger(reset) && reset > 0) {
		const wait = reset - Math.floor(Date.now() / 1000);
		if (wait > 0) return wait;
	}
	return undefined;
}

/**
 * Maps a non-2xx response onto the contract's refusals. A 403 is a rate limit when GitHub says so
 * (`retry-after`, or no requests remaining) and a permission refusal otherwise; 401 is a permission
 * refusal too, because to the caller "the credential is not good enough" is one case.
 */
export function failureForResponse(res: Response, what: string): GitProviderResult<never> {
	const message = `${what} answered ${res.status}`;
	const status = res.status;
	if (status === 429 || (status === 403 && (res.headers.get("retry-after") !== null || res.headers.get("x-ratelimit-remaining") === "0"))) {
		return gitFailure("rate_limited", message, retryAfterSeconds(res));
	}
	if (status === 401 || status === 403) return gitFailure("permission_denied", message);
	if (status === 404) return gitFailure("not_found", message);
	if (status === 409 || status === 422) return gitFailure("conflict", message);
	return gitFailure("unavailable", message);
}

/** The path of a URL, for a failure message: no query, which is where a careless caller puts a secret. */
function describe(method: string, url: string): string {
	try {
		return `${method} ${new URL(url).pathname}`;
	} catch {
		return `${method} (unparseable url)`;
	}
}

/**
 * Sends one request and parses a 2xx JSON body with `schema`. A response that does not match the
 * schema is `unavailable`: GitHub answered with something this code cannot act on. A network error
 * or a timeout is `unavailable` too. Never throws for any of those.
 */
export async function githubRequest<T>(req: GitHubRequest<T>): Promise<GitProviderResult<T>> {
	const what = describe(req.method, req.url);
	const fetchImpl = req.fetchImpl ?? fetch;
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${req.token}`,
		"X-GitHub-Api-Version": GITHUB_API_VERSION,
		"User-Agent": "alethia-console",
	};
	if (req.body !== undefined) headers["Content-Type"] = "application/json";
	let res: Response;
	try {
		res = await fetchImpl(req.url, {
			method: req.method,
			headers,
			body: req.body === undefined ? undefined : JSON.stringify(req.body),
			signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
			redirect: "error",
			cache: "no-store",
		});
	} catch {
		return gitFailure("unavailable", `${what} did not answer`);
	}
	if (!res.ok) return failureForResponse(res, what);
	let json: unknown;
	try {
		json = await res.json();
	} catch {
		return gitFailure("unavailable", `${what} answered ${res.status} with a body that is not JSON`);
	}
	const parsed = req.schema.safeParse(json);
	if (!parsed.success) {
		return gitFailure("unavailable", `${what} answered ${res.status} with a body of an unexpected shape`);
	}
	return gitOk(parsed.data);
}
