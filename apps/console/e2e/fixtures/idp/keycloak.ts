// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The real identity provider the SSO e2e signs in through (EDN-E2, #6938): a Keycloak container,
// started by `start-keycloak.sh` beside this file from the realm in `keycloak-realm.json`.
//
// WHY KEYCLOAK, AND WHY SAML. Keycloak is a complete SAML 2.0 IdP in one public image: it signs its
// responses with its own realm key, keeps its own users and login page, and answers the AuthnRequest
// the console sends. Nothing here stubs the protocol; the console validates a real signed response.
//
// OIDC is NOT driven here, and the reason is a product rule, not a gap in the fixture. The console
// reads an OIDC issuer's discovery document through its outbound guard, which accepts only a public
// https address (lib/sso/oidc-discovery.ts), and the SSO plugin refuses to fetch a token endpoint on a
// private address unless `trustedOrigins` allows it, which the console never widens. An IdP running
// beside the console on a CI runner is on a private address by construction, so an OIDC provider
// pointing at it is refused at registration, which is the behaviour a customer gets too. SAML has no
// such server-side fetch when its details are entered by hand: the browser carries the request to the
// IdP and the response back.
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

/** The IdP's SAML entity id: Keycloak names it after the realm URL the browser reached it on. */
export const IDP_ENTITY_ID = `${IDP_HTTPS_ORIGIN}/realms/${REALM}`;

/** The IdP's single sign-on URL (both bindings). */
export const IDP_SSO_URL = `${IDP_HTTPS_ORIGIN}/realms/${REALM}/protocol/saml`;

/** The IdP's SAML metadata, read over http by the test process. */
const IDP_DESCRIPTOR_URL = `${IDP_HTTP_ORIGIN}/realms/${REALM}/protocol/saml/descriptor`;

/** The members of the realm file the spec checks against the console's own URL builders. */
const realmFile = z.object({
	clients: z
		.array(
			z.object({
				clientId: z.string(),
				attributes: z.object({ saml_assertion_consumer_url_post: z.string() }),
			}),
		)
		.length(1),
});

/** The SP entity id and ACS URL the realm's SAML client is configured with. */
export function realmSamlClient(): { spEntityId: string; acsUrl: string } {
	const raw: unknown = JSON.parse(readFileSync(path.join(__dirname, "keycloak-realm.json"), "utf8"));
	const [client] = realmFile.parse(raw).clients;
	return { spEntityId: client.clientId, acsUrl: client.attributes.saml_assertion_consumer_url_post };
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
