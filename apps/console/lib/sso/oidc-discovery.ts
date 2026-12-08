// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// OIDC DISCOVERY FOR A CUSTOMER'S OWN IDENTITY PROVIDER (#8362). When an owner registers an OIDC
// provider — or moves one to another issuer — the server reads THAT issuer's discovery document and
// stores the endpoints it names.
//
// Before this, discovery went through @better-auth/sso's `discoverOIDCConfig`, which reads only from
// an origin better-auth's `trustedOrigins` accepts. That list is `[baseURL]`, and it also decides
// which redirect and callback URLs the authentication server will honour, so every real customer IdP
// (Okta, Entra ID, Google Workspace, Auth0) was refused unless an operator widened redirect trust
// for everyone by hand. By the maintainer's ruling of 2026-12-01: discovery only, per provider,
// through OUR outbound guard, and `trustedOrigins` is never widened. The plugin's function takes no
// fetch to inject, and the one hook it does take — the trust predicate — also switches its own
// private-address refusal off for whatever it accepts, so scoping it to the issuer would turn the
// guard off for exactly the URL being fetched. Hence the fetch and the checks are here.
//
// WHAT IS CHECKED, in order:
//   1. the issuer is an https URL with no query, fragment or credentials (OIDC Discovery §2, Core
//      §1.2); the outbound guard below is https-only for every customer URL, and so is this;
//   2. `<issuer>/.well-known/openid-configuration` is fetched through `safeFetch`
//      (lib/net/ssrf-guard.ts): DNS-resolved, every address public unicast, the socket pinned to the
//      checked addresses, and every redirect hop put through the same checks; with a deadline that
//      also covers reading the body, and a size cap;
//   3. the document is a JSON object whose `issuer` equals the issuer asked for, character for
//      character (OIDC Discovery §4.3), and that names the endpoints the plugin requires;
//   4. every endpoint this server stores is https and resolves only to public addresses — the token,
//      userinfo and JWKS endpoints are fetched by the server at sign-in, and the authorization
//      endpoint is where a person's browser is sent.
//
// AT SIGN-IN the plugin fetches the token, userinfo and JWKS endpoints itself (`fetchOIDCEndpoint`).
// It does not consult `trustedOrigins` for those unless the host is private, and it re-runs discovery
// only for a stored config that lacks an endpoint — which no config written from here does. So an
// external IdP signs in with `trustedOrigins` untouched.
//
// A refusal never says which address a host resolved to: that is the server's business, logged here
// and never shown or stored for a person to read (the guard's own rule).
//
// AN ISSUER ON A PRIVATE NETWORK (#9008). On a self-managed instance the operator may list exact https
// origins in ALETHIA_SSO_PRIVATE_ISSUERS (./private-issuers.ts). Steps 2 and 4 then accept a private or
// loopback address for a URL on a listed origin, and only for one: the guard is handed the list, judges
// each URL (and each redirect hop) by its own exact origin, and still refuses link-local, unspecified
// and multicast addresses there. Step 1 and step 3 are unchanged, so https is still required and the
// document must still name the issuer exactly. A refusal on a self-managed instance adds one sentence
// saying the allowlist exists; it never says what the host resolved to.

import "server-only";
import type { SsoOidcDiscovery, SsoTokenEndpointAuthentication } from "@alethia/enterprise-api";
import { z } from "zod";
import { SsrfError, UNREACHABLE_DESTINATION, assertSafeUrl, safeFetch } from "@/lib/net/ssrf-guard";
import { log } from "@/lib/observability/log";
import { PRIVATE_ISSUER_HINT, isSelfManaged, privateIssuerOrigins } from "@/lib/sso/private-issuers";

/** How long a discovery may take, request and body together: the plugin's own ten seconds. */
export const OIDC_DISCOVERY_TIMEOUT_MS = 10_000;

/** The largest discovery document read. Real ones are a few kilobytes; Entra ID's is under 2 KiB. */
export const OIDC_DISCOVERY_MAX_BYTES = 256 * 1024;

/** The path OIDC Discovery §4 puts the document at, under the issuer. */
const WELL_KNOWN = "/.well-known/openid-configuration";

/** The document fields @better-auth/sso requires (`REQUIRED_DISCOVERY_FIELDS`). */
const REQUIRED_FIELDS = ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"] as const;

/**
 * The members of a discovery document this server reads. Every one is optional here so a missing
 * required one is answered by name rather than as a shape error; a member of the wrong type is a
 * shape error.
 */
const discoveryDocument = z.object({
	issuer: z.string().optional(),
	authorization_endpoint: z.string().optional(),
	token_endpoint: z.string().optional(),
	jwks_uri: z.string().optional(),
	userinfo_endpoint: z.string().optional(),
	token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});

/** A discovery document as this server reads it. */
type DiscoveryDocument = z.infer<typeof discoveryDocument>;

/** A refusal, with the sentence a person is shown. */
function refused(message: string): SsoOidcDiscovery {
	return { ok: false, message };
}

/** Why an issuer cannot be discovered from, or null when it can. Nothing here touches the network. */
export function issuerRefusal(issuer: string): string | null {
	let url: URL;
	try {
		url = new URL(issuer);
	} catch {
		return "The issuer must be a URL";
	}
	if (url.protocol !== "https:") return "The issuer of an OIDC provider must be an https URL";
	if (url.search || url.hash || issuer.includes("?") || issuer.includes("#")) {
		return "The issuer of an OIDC provider must not carry a query or a fragment";
	}
	if (url.username || url.password) return "The issuer of an OIDC provider must not carry credentials";
	return null;
}

/** The discovery URL of an issuer: the plugin's `computeDiscoveryUrl`, so the stored value is the same. */
export function discoveryUrlFor(issuer: string): string {
	return `${issuer.endsWith("/") ? issuer.slice(0, -1) : issuer}${WELL_KNOWN}`;
}

/**
 * An endpoint the document names, made absolute the way the plugin's `normalizeUrl` makes it: an
 * absolute http(s) URL as written, else a path under the issuer's. Null when neither reading works.
 */
export function normalizeEndpoint(endpoint: string, issuer: string): string | null {
	try {
		const url = new URL(endpoint);
		if (url.protocol === "http:" || url.protocol === "https:") return url.toString();
		return null;
	} catch {
		// Not absolute: read it as a path under the issuer, below.
	}
	try {
		const base = new URL(issuer);
		const basePath = base.pathname.replace(/\/+$/, "");
		return new URL(`${basePath}/${endpoint.replace(/^\/+/, "")}`, base.origin).toString();
	} catch {
		return null;
	}
}

/** The token endpoint authentication the plugin would pick from the methods the document lists. */
export function selectTokenEndpointAuthentication(supported: readonly string[] | undefined): SsoTokenEndpointAuthentication {
	if (!supported || supported.length === 0) return "client_secret_basic";
	if (supported.includes("client_secret_basic")) return "client_secret_basic";
	if (supported.includes("client_secret_post")) return "client_secret_post";
	if (supported.includes("private_key_jwt")) return "private_key_jwt";
	return "client_secret_basic";
}

/** Thrown when a body outgrows {@link OIDC_DISCOVERY_MAX_BYTES}. */
export class TooLarge extends Error {}

/** Thrown when the deadline passes while the body is still arriving. */
export class TimedOut extends Error {}

/** The part of a response body stream {@link readCapped} uses (undici's and the DOM's both fit). */
interface ByteStream {
	getReader(): { read(): Promise<{ done: boolean; value?: unknown }>; cancel(): Promise<void> };
}

/**
 * Reads a response body as text, refusing one larger than `maxBytes` and giving up at `deadline`.
 * The guard's own timer stops at the response headers, so the body needs one of its own.
 */
export async function readCapped(body: ByteStream | null, maxBytes: number, deadline: number): Promise<string> {
	if (!body) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TimedOut()), Math.max(0, deadline - Date.now()));
	});
	try {
		for (;;) {
			const { done, value } = await Promise.race([reader.read(), expired]);
			if (done) break;
			if (!(value instanceof Uint8Array)) throw new TypeError("discovery: the body stream yielded something other than bytes");
			total += value.byteLength;
			if (total > maxBytes) throw new TooLarge();
			chunks.push(value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		clearTimeout(timer);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/** Whether a thrown value is the abort of a request that ran out of time. */
export function isAbort(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/** The guard's refusal sentence, with the allowlist named on a self-managed instance. */
function unreachable(): string {
	return isSelfManaged() ? `${UNREACHABLE_DESTINATION} ${PRIVATE_ISSUER_HINT}` : UNREACHABLE_DESTINATION;
}

/**
 * The sentence for an endpoint that is not https on a public address (or on a listed private
 * origin), or null when it is.
 */
async function endpointRefusal(name: string, url: string, privateOrigins: ReadonlySet<string>): Promise<string | null> {
	if (!url.startsWith("https:")) return `Invalid OIDC endpoint URL: the ${name} must be an https URL`;
	try {
		await assertSafeUrl(url, { privateOrigins });
		return null;
	} catch (error) {
		if (!(error instanceof SsrfError)) throw error;
		log.warn("[sso] OIDC discovery: an endpoint was refused by the outbound guard", { err: error, endpoint: name });
		return `The OIDC provider's ${name} is not usable. ${unreachable()}`;
	}
}

/** An endpoint the document names, made absolute and checked, or the refusal. */
async function checkedEndpoint(
	name: string,
	value: string,
	issuer: string,
	privateOrigins: ReadonlySet<string>,
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
	const url = normalizeEndpoint(value, issuer);
	if (!url) return { ok: false, message: `Invalid OIDC endpoint URL: the ${name} is not a URL` };
	const refusal = await endpointRefusal(name, url, privateOrigins);
	return refusal ? { ok: false, message: refusal } : { ok: true, url };
}

/** Fetches the discovery document's text, or the refusal that stopped it. */
async function fetchDocument(
	discoveryUrl: string,
	privateOrigins: ReadonlySet<string>,
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
	const deadline = Date.now() + OIDC_DISCOVERY_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), OIDC_DISCOVERY_TIMEOUT_MS);
	try {
		const response = await safeFetch(
			discoveryUrl,
			{ method: "GET", headers: { accept: "application/json" }, signal: controller.signal },
			{ privateOrigins },
		);
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			return {
				ok: false,
				message:
					"OIDC discovery endpoint not found. The issuer may not support OIDC discovery, or the URL is incorrect.",
			};
		}
		if (response.status < 200 || response.status >= 300) {
			await response.body?.cancel().catch(() => {});
			return { ok: false, message: `OIDC discovery failed: the discovery endpoint answered HTTP ${response.status}` };
		}
		const text = await readCapped(response.body, OIDC_DISCOVERY_MAX_BYTES, deadline);
		return { ok: true, text };
	} catch (error) {
		if (error instanceof SsrfError) {
			log.warn("[sso] OIDC discovery refused by the outbound guard", { err: error });
			return { ok: false, message: `OIDC discovery failed: ${unreachable()}` };
		}
		if (error instanceof TooLarge) {
			return { ok: false, message: "OIDC discovery returned invalid data: the document is larger than 256 KiB" };
		}
		if (error instanceof TimedOut || isAbort(error)) return { ok: false, message: "OIDC discovery timed out" };
		log.warn("[sso] OIDC discovery request failed", { err: error });
		return { ok: false, message: "OIDC discovery failed: the issuer could not be reached" };
	} finally {
		clearTimeout(timer);
	}
}

/** Parses the document text into the members this server reads, or the refusal. */
function parseDocument(text: string): { ok: true; doc: DiscoveryDocument } | { ok: false; message: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, message: "OIDC discovery returned invalid data: the document is not JSON" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { ok: false, message: "OIDC discovery returned invalid data: the document is not a JSON object" };
	}
	const shaped = discoveryDocument.safeParse(parsed);
	if (!shaped.success) {
		return { ok: false, message: "OIDC discovery returned invalid data: a member has the wrong type" };
	}
	return { ok: true, doc: shaped.data };
}

/**
 * Discovers an OIDC provider's configuration from its issuer, through the outbound guard, and
 * validates it (the header above lists the checks). Never throws for anything the issuer or the
 * network did; the refusal's sentence is safe to show a person verbatim.
 *
 * @param issuer the issuer the administrator gave, exactly as given
 * @param privateOrigins the operator's allowlist of private issuer origins; this process's by default
 *   (empty on a hosted deployment)
 */
export async function discoverOidcProvider(
	issuer: string,
	privateOrigins: ReadonlySet<string> = privateIssuerOrigins(),
): Promise<SsoOidcDiscovery> {
	const invalidIssuer = issuerRefusal(issuer);
	if (invalidIssuer) return refused(invalidIssuer);

	const discoveryEndpoint = discoveryUrlFor(issuer);
	const fetched = await fetchDocument(discoveryEndpoint, privateOrigins);
	if (!fetched.ok) return refused(fetched.message);
	const parsed = parseDocument(fetched.text);
	if (!parsed.ok) return refused(parsed.message);
	const doc = parsed.doc;

	const missing = REQUIRED_FIELDS.filter((field) => !doc[field]);
	if (missing.length > 0) {
		return refused(`OIDC discovery document is missing required fields: ${missing.join(", ")}`);
	}
	if (doc.issuer !== issuer) {
		// The document's value is the IdP's text, shown back to the administrator: bounded, never whole.
		const said = doc.issuer ?? "";
		const named = said.length > 200 ? `${said.slice(0, 200)}…` : said;
		return refused(`OIDC issuer mismatch: the discovery document names "${named}", not "${issuer}"`);
	}

	// The required ones are present (checked above); the userinfo endpoint is optional.
	const authorizationEndpoint = await checkedEndpoint("authorization endpoint", doc.authorization_endpoint ?? "", issuer, privateOrigins);
	if (!authorizationEndpoint.ok) return refused(authorizationEndpoint.message);
	const tokenEndpoint = await checkedEndpoint("token endpoint", doc.token_endpoint ?? "", issuer, privateOrigins);
	if (!tokenEndpoint.ok) return refused(tokenEndpoint.message);
	const jwksEndpoint = await checkedEndpoint("JWKS endpoint", doc.jwks_uri ?? "", issuer, privateOrigins);
	if (!jwksEndpoint.ok) return refused(jwksEndpoint.message);
	let userInfoEndpoint: string | undefined;
	if (doc.userinfo_endpoint) {
		const checked = await checkedEndpoint("userinfo endpoint", doc.userinfo_endpoint, issuer, privateOrigins);
		if (!checked.ok) return refused(checked.message);
		userInfoEndpoint = checked.url;
	}

	return {
		ok: true,
		config: {
			issuer,
			discoveryEndpoint,
			authorizationEndpoint: authorizationEndpoint.url,
			tokenEndpoint: tokenEndpoint.url,
			jwksEndpoint: jwksEndpoint.url,
			...(userInfoEndpoint ? { userInfoEndpoint } : {}),
			tokenEndpointAuthentication: selectTokenEndpointAuthentication(doc.token_endpoint_auth_methods_supported),
		},
	};
}
