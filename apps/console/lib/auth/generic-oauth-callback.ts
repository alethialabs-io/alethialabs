// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The callback address of the generic OAuth providers (GitLab, Bitbucket).
//
// Every GitLab application and Bitbucket OAuth consumer that runs this console — production's and
// every self-hoster's — was registered with `<origin>/api/auth/oauth2/callback/<id>`, the path
// Better Auth's generic OAuth plugin served before 1.7. 1.7 serves those providers from the core
// `/callback/:id` instead and, left to itself, sends `redirect_uri=<origin>/api/auth/callback/<id>`,
// which the provider refuses ("The redirect URI included is not valid" / "redirect_uri is not
// registered for client"). That broke connecting GitLab and Bitbucket in production on 2026-12-25.
//
// So the address the provider sees stays the registered one: each generic provider is configured
// with `redirectURI` set to {@link genericOAuthRedirectURI}, which Better Auth sends both on the
// authorize request and on the token exchange (the provider requires the two to be identical), and
// `app/api/auth/oauth2/callback/[providerId]/route.ts` hands a request arriving there to Better
// Auth's `/callback/:id` in-process, with its query string, cookies and headers untouched.
//
// The documented URL (deploy/prod/secrets.local.env.example, deploy/prod/.env.production.example,
// apps/docs/content/docs/self-host/configuration.mdx) and this one are pinned together by
// tests/lib/auth/generic-oauth-callback.test.ts.

/** The ids of the providers registered through Better Auth's generic OAuth plugin. */
export const GENERIC_OAUTH_PROVIDER_IDS = ["gitlab", "bitbucket"] as const;

/** A generic OAuth provider id. */
export type GenericOAuthProviderId = (typeof GENERIC_OAUTH_PROVIDER_IDS)[number];

/** The path prefix the generic providers' OAuth apps are registered with. */
export const GENERIC_OAUTH_CALLBACK_PREFIX = "/api/auth/oauth2/callback/";

/** The path prefix Better Auth 1.7 serves every OAuth callback from (`/callback/:id`). */
export const CORE_OAUTH_CALLBACK_PREFIX = "/api/auth/callback/";

/** Whether `id` names a generic OAuth provider. */
export function isGenericOAuthProviderId(id: string): id is GenericOAuthProviderId {
	return GENERIC_OAUTH_PROVIDER_IDS.some((known) => known === id);
}

/**
 * The registered callback URL of generic provider `id` on the console at `baseURL`. Only the
 * origin of `baseURL` is used: the auth routes live at `/api/auth` on the console's origin whether
 * `BETTER_AUTH_URL` names the bare origin or `<origin>/api/auth`.
 */
export function genericOAuthRedirectURI(baseURL: string, id: GenericOAuthProviderId): string {
	return `${new URL(baseURL).origin}${GENERIC_OAUTH_CALLBACK_PREFIX}${id}`;
}

/**
 * The Better Auth core callback URL a request to the registered generic callback `url` is served
 * from: same origin, same query string, path `/api/auth/callback/<id>`. Null when `url` is not a
 * generic provider's registered callback, so an unknown id is never forwarded.
 */
export function coreCallbackURLFor(url: string): URL | null {
	const parsed = new URL(url);
	if (!parsed.pathname.startsWith(GENERIC_OAUTH_CALLBACK_PREFIX)) return null;
	const id = parsed.pathname.slice(GENERIC_OAUTH_CALLBACK_PREFIX.length);
	if (!isGenericOAuthProviderId(id)) return null;
	const core = new URL(parsed);
	core.pathname = `${CORE_OAUTH_CALLBACK_PREFIX}${id}`;
	return core;
}

/**
 * A copy of `request` addressed to its Better Auth core callback, or null when the request is not a
 * generic provider's registered callback. Method, headers (cookies included) and body are kept, so
 * Better Auth sees the state cookie and PKCE verifier exactly as it set them.
 */
export async function toCoreCallbackRequest(request: Request): Promise<Request | null> {
	const target = coreCallbackURLFor(request.url);
	if (!target) return null;
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	return new Request(target, {
		method: request.method,
		headers: request.headers,
		body: hasBody ? await request.arrayBuffer() : undefined,
		redirect: "manual",
	});
}
