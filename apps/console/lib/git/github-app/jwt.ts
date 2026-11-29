// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The App's own credential: a JSON Web Token signed with the App's private key, which is what GitHub
// accepts on the `/app/**` endpoints — reading an installation and minting an installation token.
//
// GitHub's rules (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app,
// read 2026-11-29): RS256; `iss` is the App's client id (the App id is also accepted); `iat` is set
// 60 seconds in the past to allow for clock drift; `exp` is at most 10 minutes after the token was
// issued. This file sets `exp` 9 minutes after the real time, which is 10 minutes after the
// backdated `iat` — at the limit by `iat`, and a minute inside it by the real time.

import { SignJWT } from "jose";
import type { GitHubAppCredentials } from "./credentials";

/** How far into the past `iat` is set, to allow for the clock of either side being ahead. */
export const APP_JWT_CLOCK_DRIFT_SECONDS = 60;

/** How long an App JWT lives, counted from the real time. GitHub refuses one above 600. */
export const APP_JWT_TTL_SECONDS = 540;

/**
 * Signs a JWT that authenticates as the App for the next {@link APP_JWT_TTL_SECONDS} seconds.
 * `now` is injectable so a test can pin the claims.
 */
export async function signAppJwt(
	app: Pick<GitHubAppCredentials, "clientId" | "privateKey">,
	now: Date = new Date(),
): Promise<string> {
	const seconds = Math.floor(now.getTime() / 1000);
	return await new SignJWT({})
		.setProtectedHeader({ alg: "RS256", typ: "JWT" })
		.setIssuer(app.clientId)
		.setIssuedAt(seconds - APP_JWT_CLOCK_DRIFT_SECONDS)
		.setExpirationTime(seconds + APP_JWT_TTL_SECONDS)
		.sign(app.privateKey);
}
