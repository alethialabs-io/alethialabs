// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub sign-in provider's options (lib/auth/index.ts registers them).
//
// SIGN-IN ASKS FOR IDENTITY ONLY (#7011, decision M27). Repository access comes from the Alethia
// Cloud GitHub App installation, so the sign-in no longer asks for the OAuth `repo` scope. Better
// Auth adds its own `read:user` and `user:email` defaults; nothing is added here.
//
// An account that granted `repo` before keeps signing in: the provider id, the client and the profile
// mapping are unchanged, and asking for fewer scopes does not revoke what GitHub already granted. The
// token that grant left on the account is what the OAuth fallback
// (lib/git/github-app/oauth-fallback.ts) still reads for repositories no installation covers.

import type { GithubOptions } from "better-auth/social-providers";

/** The GitHub OAuth app's credentials, as lib/config/auth.ts reads them. */
interface GitHubSignInCredentials {
	clientId: string;
	clientSecret: string;
}

/**
 * The options the GitHub sign-in provider is registered with. No `scope` is set, so the request
 * carries Better Auth's identity defaults and nothing else.
 */
export function githubSignInProvider(creds: GitHubSignInCredentials): GithubOptions {
	return {
		clientId: creds.clientId,
		clientSecret: creds.clientSecret,
		// Capture the GitHub login (e.g. "bobikenobi12") → seeds the org slug.
		mapProfileToUser: (profile: { login?: string }) => ({
			username: profile.login,
		}),
	};
}
