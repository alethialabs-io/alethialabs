// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The registration policy for OAuth 2.0 Dynamic Client Registration (RFC 7591) on the MCP
// authorization server (#8777).
//
// `POST /api/auth/oauth2/register` is open: anyone may call it without signing in, because that is
// how MCP clients such as claude.ai's custom connectors get a client id. So the policy for what a
// client may register is kept here, in one place, rather than left to the provider's defaults. The
// provider (@better-auth/oauth-provider, via mcp()) still runs every check of its own after this.
//
// What a registration may ask for:
//   · a PUBLIC client only. `token_endpoint_auth_method` must be `none`; when it is omitted, the
//     client is registered as `none` (RFC 7591 §3.2.1 lets the server replace a requested value,
//     and the response tells the client what it got). A confidential method is refused, so an open
//     endpoint never hands out a client secret. Public clients must use PKCE: the provider refuses
//     an authorization request from one without an S256 `code_challenge`.
//   · the `authorization_code` and `refresh_token` grants only. `client_credentials` would let a
//     client get a token with no person behind it.
//   · redirect URIs that are `https`, or `http` on an exact loopback host for a native app
//     (RFC 8252 §7.3). No custom URI schemes, no plain `http` to any other host.
//   · no metadata that makes the server call out to an address the client chose:
//     `backchannel_logout_uri` and `jwks_uri` (and `jwks`, which a public client has no use for).
//   · a `client_name` short enough to show on the consent screen, and `https` links for its
//     `client_uri`, `logo_uri`, `tos_uri` and `policy_uri`.
// Scopes are checked by the provider against the declared set (lib/auth/mcp-scopes.ts); the person
// then chooses on the consent screen what the client may actually do.
//
// Client ID Metadata Documents do not pass through this endpoint, so this policy does not apply
// to them; the cimd() plugin validates those documents.

import { APIError, createAuthMiddleware } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import { toRecord } from "@/lib/coerce";

/** The Better Auth path of the dynamic registration endpoint (after the `/api/auth` base). */
export const DCR_PATH = "/oauth2/register";

/** The only token endpoint authentication method an open registration may use. */
const PUBLIC_AUTH_METHOD = "none";

/** The grants a dynamically registered client may use. */
const ALLOWED_GRANT_TYPES: readonly string[] = ["authorization_code", "refresh_token"];

/** Hosts an `http` redirect URI may name: the exact loopback hosts of RFC 8252 §7.3 and §8.3. */
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** Metadata a public client never needs and that would make the server fetch a client-chosen URL. */
const REFUSED_FIELDS: readonly string[] = ["backchannel_logout_uri", "backchannel_logout_session_required", "jwks_uri", "jwks"];

/** Display links a client may register; each must be an https URL. */
const LINK_FIELDS: readonly string[] = ["client_uri", "logo_uri", "tos_uri", "policy_uri"];

/** The longest `client_name` the consent screen is asked to show. */
export const MAX_CLIENT_NAME_LENGTH = 100;

/** An RFC 7591 §3.2.2 registration error. */
export interface RegistrationRefusal {
	error: "invalid_redirect_uri" | "invalid_client_metadata";
	description: string;
}

/** The outcome of checking a registration request. */
export type RegistrationCheck = { ok: true; body: Record<string, unknown> } | { ok: false; refusal: RegistrationRefusal };

/** True when `value` parses as an absolute URL with the `https:` scheme. */
function isHttpsUrl(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
}

/** True when a redirect URI is `https`, or `http` on an exact loopback host. */
export function isAllowedRedirectUri(value: unknown): boolean {
	if (typeof value !== "string") return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
}

/** A refusal with the RFC 7591 error code for client metadata. */
function metadata(description: string): RegistrationCheck {
	return { ok: false, refusal: { error: "invalid_client_metadata", description } };
}

/**
 * Checks one registration request body against the policy above. Returns the body to register
 * (with `token_endpoint_auth_method` filled in when it was omitted) or the refusal to answer with.
 */
export function checkRegistration(raw: unknown): RegistrationCheck {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return metadata("the request body must be a JSON object");
	const body = toRecord(raw);

	const method = body.token_endpoint_auth_method;
	if (method !== undefined && method !== PUBLIC_AUTH_METHOD) {
		return metadata("only public clients may register: token_endpoint_auth_method must be none");
	}

	const grants = body.grant_types;
	if (grants !== undefined) {
		if (!Array.isArray(grants)) return metadata("grant_types must be an array");
		for (const grant of grants) {
			if (typeof grant !== "string" || !ALLOWED_GRANT_TYPES.includes(grant)) {
				return metadata(`grant_type ${String(grant)} is not allowed; use authorization_code and refresh_token`);
			}
		}
	}

	const redirects = body.redirect_uris;
	if (!Array.isArray(redirects) || redirects.length === 0) {
		return { ok: false, refusal: { error: "invalid_redirect_uri", description: "redirect_uris is required" } };
	}
	for (const uri of redirects) {
		if (!isAllowedRedirectUri(uri)) {
			return {
				ok: false,
				refusal: {
					error: "invalid_redirect_uri",
					description: "redirect URIs must use https, or http on localhost, 127.0.0.1 or [::1]",
				},
			};
		}
	}

	for (const field of REFUSED_FIELDS) {
		if (body[field] !== undefined) return metadata(`${field} is not supported for dynamically registered clients`);
	}

	const name = body.client_name;
	if (name !== undefined && (typeof name !== "string" || name.length > MAX_CLIENT_NAME_LENGTH)) {
		return metadata(`client_name must be a string of at most ${MAX_CLIENT_NAME_LENGTH} characters`);
	}
	for (const field of LINK_FIELDS) {
		if (body[field] !== undefined && !isHttpsUrl(body[field])) return metadata(`${field} must be an https URL`);
	}

	return { ok: true, body: { ...body, token_endpoint_auth_method: PUBLIC_AUTH_METHOD } };
}

/**
 * The Better Auth plugin that applies {@link checkRegistration} before the provider's registration
 * endpoint runs, for every caller — signed in or not. A refusal answers 400 with the RFC 7591 error.
 */
export const dynamicRegistrationPolicy = {
	id: "dynamic-registration-policy",
	hooks: {
		before: [
			{
				matcher: (ctx: { path?: string }) => ctx.path === DCR_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					const check = checkRegistration(ctx.body);
					if (!check.ok) {
						throw new APIError("BAD_REQUEST", {
							error: check.refusal.error,
							error_description: check.refusal.description,
						});
					}
					return { context: { body: check.body } };
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
