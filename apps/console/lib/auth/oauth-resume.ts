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

/**
 * The provider's signed query out of a login page's `search`, as `oauthProviderClient()` sends it in
 * `oauth_query`: the parameters the signature names (`ba_param`), plus `ba_param` and `sig`. Null
 * when the page carries no signature. The SSO entry (`/sso/<slug>`) is a navigation, not an auth
 * client call, so the form hands this to the route itself (#8042), which puts it in the sign-in body.
 * The server verifies it there; nothing here is trusted.
 */
export function signedOAuthQuery(search: string): string | null {
	const params = new URLSearchParams(search);
	if (!params.has("sig")) return null;
	const named = new Set(params.getAll("ba_param"));
	if (named.size === 0) return null;
	const signed = new URLSearchParams();
	for (const [key, value] of params.entries()) {
		if (key === "sig" || key === "ba_param" || named.has(key)) signed.append(key, value);
	}
	return signed.toString();
}

/**
 * Whether the provider's signed sign-in link has expired: its `exp` (seconds since the epoch) is in
 * the past. The server refuses every sign-in that carries an expired signature, so once this is
 * true no sign-in on the page can continue the connection, and the person has to start it again
 * from their app (#8042). A missing or unreadable `exp` is not called expired; the server decides.
 */
export function oauthResumeExpired(params: URLSearchParams, now: Date = new Date()): boolean {
	const raw = params.get("exp");
	if (raw === null || raw === "") return false;
	const exp = Number(raw);
	if (!Number.isFinite(exp)) return false;
	return exp * 1000 < now.getTime();
}

/** The signature's own parameters, which the authorize endpoint must not see again. */
const SIGNATURE_PARAMS = ["sig", "exp", "ba_iat", "ba_pl", "ba_param"];

/**
 * The authorize request a signed `oauth_query` stands for, as a same-origin path to land on after
 * sign-in: `/api/auth/oauth2/authorize` with the client's own parameters, the signature's removed,
 * and `prompt=login` dropped (the person has just signed in, so asking again would loop).
 *
 * The SSO route uses it as the sign-in's `callbackURL` (#8042). An OIDC provider's callback is
 * resumed by the plugin's after-sign-in hook before that URL is reached; a SAML response's relay
 * state does not carry the plugin's context, so there the browser lands here and the authorize
 * endpoint continues with the new session. Build it only from a query the server has verified.
 */
export function oauthAuthorizeContinuation(oauthQuery: string): string {
	const params = new URLSearchParams(oauthQuery);
	for (const name of SIGNATURE_PARAMS) params.delete(name);
	const prompt = params.get("prompt");
	if (prompt !== null) {
		const kept = prompt.split(" ").filter((p) => p !== "" && p !== "login");
		if (kept.length > 0) params.set("prompt", kept.join(" "));
		else params.delete("prompt");
	}
	return `/api/auth/oauth2/authorize?${params.toString()}`;
}
