// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The URLs an identity provider's admin copies from Alethia (#8363). They are the routes
// @better-auth/sso serves under the auth handler's base path (`/api/auth`), and each one names the
// provider: the plugin mounts the SAML assertion consumer at `/sso/saml2/sp/acs/:providerId`, the SP
// metadata at `/sso/saml2/sp/metadata?providerId=`, and the OIDC callback at `/sso/callback/:providerId`
// (read from the plugin source of the lockfile's version, 1.7.29). The settings page once showed the
// ACS URL with no provider id and the metadata URL with no query — an ACS URL no route answers and a
// metadata URL the plugin refuses for a missing parameter.

/** Where the console mounts better-auth's handler (app/api/auth/[...all]). */
const AUTH_BASE_PATH = "/api/auth";

/** What a SAML identity provider is configured with on its side. */
export interface SamlSpUrls {
	/** Assertion Consumer Service URL — where the IdP posts its SAML response. */
	acsUrl: string;
	/** Alethia's SP metadata for this provider; an IdP that imports metadata reads it from here. */
	metadataUrl: string;
}

/** The auth handler's base URL on `origin`, with any trailing slash of the origin dropped. */
function authBase(origin: string): string {
	return `${origin.replace(/\/+$/, "")}${AUTH_BASE_PATH}`;
}

/** The SAML service-provider URLs for one provider, as the plugin routes them. */
export function samlSpUrls(origin: string, providerId: string): SamlSpUrls {
	const base = authBase(origin);
	return {
		acsUrl: `${base}/sso/saml2/sp/acs/${encodeURIComponent(providerId)}`,
		metadataUrl: `${base}/sso/saml2/sp/metadata?providerId=${encodeURIComponent(providerId)}`,
	};
}

/** The OIDC redirect URI an identity provider must allow for one provider. */
export function oidcRedirectUri(origin: string, providerId: string): string {
	return `${authBase(origin)}/sso/callback/${encodeURIComponent(providerId)}`;
}

/**
 * The SP entity id Alethia gives a new SAML provider: its SP metadata URL, the convention the big
 * IdPs expect (#8363). Alethia sets it; the admin never types it. A provider registered before
 * #8363 keeps the value it was stored with (often its IdP's own id), so a stored provider's SP
 * entity id is its `issuer`, not this.
 */
export function samlSpEntityId(origin: string, providerId: string): string {
	return samlSpUrls(origin, providerId).metadataUrl;
}
