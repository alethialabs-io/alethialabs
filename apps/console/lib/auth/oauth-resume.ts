// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Resuming an OAuth authorization after sign-in (the MCP connector flow).
 *
 * `@better-auth/oauth-provider` sends a signed-out `/api/auth/oauth2/authorize` request to `/login`
 * with the authorize query plus a signature over it (`exp`, `ba_iat`, `ba_param`, `sig`). The
 * resume is the plugin's, not ours:
 *
 *   · `oauthProviderClient()` (lib/auth/client.ts) adds that signed query, as `oauth_query`, to every
 *     non-GET auth request the login page makes. The server verifies the signature and its expiry
 *     before the sign-in runs, and refuses the request if either fails.
 *   · When a sign-in sets a session cookie, the server's after-hook runs the authorization itself.
 *     A fetch (email OTP) is answered `{ redirect: true, url }`; a navigation (the social provider's
 *     callback) is redirected there directly.
 *
 * `url` is the client's `redirect_uri` with the code, or the consent page. The form only has to
 * follow it. It never builds an authorize URL of its own: the endpoint the old `mcp()` plugin
 * served, `/api/auth/mcp/authorize`, does not exist in Better Auth 1.7.
 */

/** Schemes a browser must never be sent to, whatever the server answered. */
const DANGEROUS_SCHEMES = ["javascript:", "data:", "vbscript:"];

/**
 * Whether the login page was reached by the OAuth provider's signed-out redirect: an authorize
 * request (`client_id`, `response_type`) carrying the provider's signature (`sig`). The signature is
 * checked on the server; this only decides what the form does after sign-in.
 */
export function isOAuthResumeQuery(params: URLSearchParams): boolean {
	return params.has("client_id") && params.has("response_type") && params.has("sig");
}

/**
 * The URL the server's after-sign-in hook answered with (`{ redirect: true, url }`), or null when the
 * answer is not one or names a dangerous scheme. A relative URL (the consent page) is allowed; so is
 * a native client's own scheme, which is the `redirect_uri` it registered.
 */
export function oauthResumeUrl(data: unknown): string | null {
	if (typeof data !== "object" || data === null) return null;
	if (!("redirect" in data) || data.redirect !== true) return null;
	if (!("url" in data) || typeof data.url !== "string" || data.url === "") return null;
	const url = data.url;
	let protocol: string;
	try {
		protocol = new URL(url, "https://relative.invalid").protocol;
	} catch {
		return null;
	}
	return DANGEROUS_SCHEMES.includes(protocol) ? null : url;
}
