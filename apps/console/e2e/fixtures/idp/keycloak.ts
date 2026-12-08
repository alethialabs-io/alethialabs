// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The real identity provider the SSO e2e signs in through (EDN-E2, #6938): a Keycloak container,
// started by `start-keycloak.sh` beside this file from the realm in `keycloak-realm.json`.
//
// WHY KEYCLOAK. Keycloak is a complete SAML 2.0 and OIDC IdP in one public image: it signs its
// responses and tokens with its own realm key, keeps its own users and login page, and answers the
// AuthnRequest or authorization request the console sends. Nothing here stubs either protocol.
//
// OIDC AND THE ALLOWLIST (#9008). The console reads an OIDC issuer's discovery document, and at sign-in
// its token and JWKS endpoints, from its own server, and by default accepts only a public https address
// for them. An IdP running beside the console on a CI runner is on loopback by construction, so the
// workflow lists its origin in ALETHIA_SSO_PRIVATE_ISSUERS, exactly as a self-hoster with an internal
// IdP would, and gives the console's Node process the run's throwaway certificate to trust
// (NODE_EXTRA_CA_CERTS): TLS is verified, never switched off. The OIDC spec drives that path. SAML
// needs neither when its details are entered by hand: the browser carries the request and response.
//
// THE REALM AND THE CONSOLE MUST AGREE on the provider id and the console origin: the realm's client
// id is the SP entity id the console gives the provider, and its ACS URL is the console's. The spec
// checks both against `lib/sso/sp-urls.ts` before it drives anything, so a renamed route or a moved
// origin fails as a fixture mismatch, not as an opaque Keycloak error page.

import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/** The provider id the realm's SAML client is configured for. */
export const SAML_PROVIDER_ID = "keycloak-saml";

/** The provider id the realm's OIDC client's redirect URI names. */
export const OIDC_PROVIDER_ID = "keycloak-oidc";

/** The email domain of the realm's OIDC user: another domain, so the two specs never share a person. */
export const OIDC_DOMAIN = "oidc-e2e.test";

/**
 * The realm's OIDC user. The password is a fixture value, not a secret: the IdP dies with the run. The
 * realm grants it Keycloak's `offline_access` role, because the SSO plugin asks for the
 * `offline_access` scope and Keycloak refuses the code exchange for a user without that role.
 */
export const OIDC_USER = {
	username: "grace",
	password: "sso-e2e-not-a-secret",
	email: `grace@${OIDC_DOMAIN}`,
} as const;

/** The realm's confidential OIDC client. Fixture values, imported with the realm and gone with the run. */
export const OIDC_CLIENT = { clientId: "alethia-oidc-e2e", clientSecret: "sso-e2e-oidc-not-a-secret" } as const;

/** The email domain the realm's users are on; the provider is registered for it. */
export const SSO_DOMAIN = "sso-e2e.test";

/** The realm's one user. The password is a fixture value, not a secret: the IdP dies with the run. */
export const SSO_USER = {
	username: "ada",
	password: "sso-e2e-not-a-secret",
	email: `ada@${SSO_DOMAIN}`,
	name: "Ada Lovelace",
} as const;

/** The Keycloak realm the fixture imports. */
const REALM = "alethia-e2e";

/** Where the browser reaches the IdP. https, because the console's form takes only an https sign-on URL. */
export const IDP_HTTPS_ORIGIN = process.env.SSO_E2E_IDP_HTTPS_ORIGIN ?? "https://localhost:8443";

/** Where the test process reads the IdP's metadata: plain http, so Node needs no trust for the self-signed cert. */
const IDP_HTTP_ORIGIN = process.env.SSO_E2E_IDP_HTTP_ORIGIN ?? "http://localhost:8080";

/**
 * The OIDC issuer. Keycloak names it after the realm URL it is reached on, and the console and the
 * browser both reach it on the https origin, so the discovery document's `issuer` is exactly this.
 */
export const OIDC_ISSUER = `${IDP_HTTPS_ORIGIN}/realms/${REALM}`;

/** The IdP's SAML entity id: Keycloak names it after the realm URL the browser reached it on. */
export const IDP_ENTITY_ID = `${IDP_HTTPS_ORIGIN}/realms/${REALM}`;

/** The IdP's single sign-on URL (both bindings). */
export const IDP_SSO_URL = `${IDP_HTTPS_ORIGIN}/realms/${REALM}/protocol/saml`;

/** The IdP's SAML metadata, read over http by the test process. */
const IDP_DESCRIPTOR_URL = `${IDP_HTTP_ORIGIN}/realms/${REALM}/protocol/saml/descriptor`;

/** The realm's SAML client, as the spec checks it against the console's own URL builders. */
const samlClient = z.object({
	protocol: z.literal("saml"),
	clientId: z.string(),
	attributes: z.object({ saml_assertion_consumer_url_post: z.string() }),
});

/** The realm's OIDC client, as the spec checks it against the console's own URL builders. */
const oidcClient = z.object({
	protocol: z.literal("openid-connect"),
	clientId: z.string(),
	secret: z.string(),
	redirectUris: z.array(z.string()).length(1),
});

/** The members of the realm file the specs read: exactly one SAML and one OIDC client. */
const realmFile = z.object({ clients: z.array(z.union([samlClient, oidcClient])).length(2) });

/** The realm file's clients. */
function realmClients(): z.infer<typeof realmFile>["clients"] {
	const raw: unknown = JSON.parse(readFileSync(path.join(__dirname, "keycloak-realm.json"), "utf8"));
	return realmFile.parse(raw).clients;
}

/** The SP entity id and ACS URL the realm's SAML client is configured with. */
export function realmSamlClient(): { spEntityId: string; acsUrl: string } {
	const client = realmClients().find((c) => c.protocol === "saml");
	if (!client || client.protocol !== "saml") throw new Error("keycloak-realm.json has no SAML client");
	return { spEntityId: client.clientId, acsUrl: client.attributes.saml_assertion_consumer_url_post };
}

/** The client id, secret and redirect URI the realm's OIDC client is configured with. */
export function realmOidcClient(): { clientId: string; clientSecret: string; redirectUri: string } {
	const client = realmClients().find((c) => c.protocol === "openid-connect");
	if (!client || client.protocol !== "openid-connect") throw new Error("keycloak-realm.json has no OIDC client");
	return { clientId: client.clientId, clientSecret: client.secret, redirectUri: client.redirectUris[0] };
}

/**
 * The IdP's signing certificate as PEM, read from its live SAML metadata. Read rather than committed:
 * Keycloak generates the realm key at import, so no private key sits in the repository, and the
 * certificate the admin pastes is exactly the one the IdP signs with. Throws, naming the start script,
 * when the IdP is not reachable: a run without its IdP is a failure, never a skip.
 */
export async function idpSigningCertificate(): Promise<string> {
	let xml: string;
	try {
		const response = await fetch(IDP_DESCRIPTOR_URL, { signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		xml = await response.text();
	} catch (error) {
		throw new Error(
			`The SSO e2e IdP is not reachable at ${IDP_DESCRIPTOR_URL} (${String(error)}). ` +
				"Start it with apps/console/e2e/fixtures/idp/start-keycloak.sh before running --project=sso.",
		);
	}
	// The signing KeyDescriptor's certificate. Keycloak lists one signing key for a fresh realm.
	const signing = /<(?:md:)?KeyDescriptor use="signing">([\s\S]*?)<\/(?:md:)?KeyDescriptor>/.exec(xml);
	const cert = /<(?:ds:)?X509Certificate>([^<]+)<\/(?:ds:)?X509Certificate>/.exec(signing?.[1] ?? xml);
	if (!cert) throw new Error(`No signing certificate in the IdP metadata at ${IDP_DESCRIPTOR_URL}`);
	const body = cert[1].replace(/\s+/g, "");
	const lines = body.match(/.{1,64}/g) ?? [];
	return ["-----BEGIN CERTIFICATE-----", ...lines, "-----END CERTIFICATE-----"].join("\n");
}
