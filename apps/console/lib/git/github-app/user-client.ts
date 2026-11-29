// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub calls made AS THE PERSON who installed the App: turn the callback's one-time `code` into
// a user access token, and ask GitHub which installations that person can see.
//
// WHY THE INSTALL CALLBACK NEEDS THESE. The callback URL carries `installation_id` as a query
// parameter, and anyone can type one. GitHub's guidance is not to trust it: exchange the `code` for a
// user token and check that the installation is among the ones `GET /user/installations` lists for
// that user (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user,
// and "Generating a user access token", read 2026-11-29). An installation the signed-in person cannot
// see on GitHub is therefore never bound. The user token is used for these calls only and is dropped;
// it is not stored.

import { z } from "zod";
import { type GitProviderResult, gitFailure, gitOk } from "@/lib/git/provider/git-provider";
import { failureForResponse, type FetchLike, GITHUB_CALL_TIMEOUT_MS, githubRequest } from "./api";
import { LIST_PAGE_SIZE, MAX_LIST_PAGES } from "./app-client";
import type { GitHubAppCredentials } from "./credentials";

const tokenAnswerSchema = z.union([
	z.object({ access_token: z.string().min(1) }),
	z.object({ error: z.string() }),
]);

/**
 * Exchanges the callback's one-time `code` for a user access token. A code that is wrong, used or
 * expired comes back from GitHub as a 200 carrying `error`, which is `permission_denied` here.
 */
export async function exchangeUserCode(
	app: GitHubAppCredentials,
	code: string,
	fetchImpl: FetchLike = fetch,
): Promise<GitProviderResult<string>> {
	const what = "POST /login/oauth/access_token";
	let res: Response;
	try {
		res = await fetchImpl(`https://${app.webHost}/login/oauth/access_token`, {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "alethia-console" },
			body: JSON.stringify({ client_id: app.clientId, client_secret: app.clientSecret, code }),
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
		return gitFailure("unavailable", `${what} answered with a body that is not JSON`);
	}
	const parsed = tokenAnswerSchema.safeParse(json);
	if (!parsed.success) return gitFailure("unavailable", `${what} answered with a body of an unexpected shape`);
	if ("error" in parsed.data) return gitFailure("permission_denied", `${what} refused the code (${parsed.data.error})`);
	return gitOk(parsed.data.access_token);
}

const userInstallationsPageSchema = z.object({
	installations: z.array(z.object({ id: z.number().int().positive() })),
});

/**
 * Whether the person whose token this is can see `installationId` on GitHub. Reads every page of
 * `GET /user/installations`; a listing longer than the page cap is refused (`unavailable`) rather than
 * answered "no" from a partial read or "yes" from nothing.
 */
export async function userCanSeeInstallation(
	app: GitHubAppCredentials,
	userToken: string,
	installationId: string,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<boolean>> {
	for (let page = 1; page <= MAX_LIST_PAGES; page++) {
		const res = await githubRequest({
			method: "GET",
			url: `${app.apiBaseUrl}/user/installations?per_page=${LIST_PAGE_SIZE}&page=${page}`,
			token: userToken,
			schema: userInstallationsPageSchema,
			fetchImpl,
		});
		if (!res.ok) return res;
		if (res.value.installations.some((i) => String(i.id) === installationId)) return gitOk(true);
		if (res.value.installations.length < LIST_PAGE_SIZE) return gitOk(false);
	}
	return gitFailure("unavailable", `the user lists more than ${MAX_LIST_PAGES * LIST_PAGE_SIZE} installations`);
}
