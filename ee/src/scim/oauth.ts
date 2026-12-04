// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The OAuth 2.0 client-credentials mode of SCIM (editions identity spec §9.3 item 4): Microsoft
// requires it of a new Entra gallery app. The identity provider exchanges a client id and secret at
// the token endpoint for a short-lived access token, then presents that token as the SCIM bearer.
//
// No new credential kind is stored. The client id is the connection's public id
// (`ba_scim_connection_…`) and the client secret is one of the connection's managed credentials,
// so the rules of Q15 hold for both modes alike: at most two live, expiry required, shown once,
// stored as a digest, revoked and rotated from the same place.
//
// The access token is a JWT signed with HS256 under a key derived from the instance digest secret
// for this one purpose. It carries the credential it was issued for, and every SCIM request that
// presents it re-reads that credential: revoking or expiring the client secret ends every token
// issued from it at once, not when the token would have expired. A token lives at most one hour,
// and never past its credential.
//
// The plugin calls the verifier below (`authentication.verifyBearerToken`) only for a bearer that
// is not a managed token, and marks the principal `oauth-bearer`. It refuses a verified principal
// that claims a managed connection id (`ba_scim_connection_…` is the managed catalogue's own
// namespace), so an access token is admitted as the connection's OAUTH connection,
// `oauth_<connection id>` ({@link oauthConnectionId}): same organization, same credentials, its own
// set of SCIM resources. An identity provider uses one mode per connection, and Entra's gallery
// app uses OAuth only, so the two sets never need to be one.

import { createHmac, timingSafeEqual } from "node:crypto";
import * as jose from "jose";
import {
	type AuthenticCredential,
	authenticateManagedToken,
	isScimScope,
	liveCredential,
	type ScimScope,
} from "./credentials";
import type { ScimQueryRunner } from "./rows";

/** The SCIM connection an access token of managed connection `connectionId` is admitted as. */
export function oauthConnectionId(connectionId: string): string {
	return `oauth_${connectionId}`;
}

/** The token endpoint's path under the auth server's base path (`/api/auth`). */
export const SCIM_OAUTH_TOKEN_PATH = "/scim/oauth/token";

/** The longest an access token lives. */
export const ACCESS_TOKEN_TTL_SECONDS = 3600;

const ISSUER = "urn:alethia:scim:oauth";
const AUDIENCE = "urn:alethia:scim";

/** The signing key, derived from the digest secret for access tokens only. */
function signingKey(secret: string): Uint8Array {
	return new Uint8Array(createHmac("sha256", secret).update("alethia-scim-oauth-access-token-v1").digest());
}

/** An issued access token, as the token endpoint answers it (RFC 6749 §5.1). */
export interface AccessTokenResponse {
	access_token: string;
	token_type: "Bearer";
	expires_in: number;
	scope: string;
}

/** An OAuth error (RFC 6749 §5.2), with the HTTP status it is answered with. */
export interface OAuthError {
	status: 400 | 401;
	error: "invalid_request" | "invalid_client" | "unsupported_grant_type" | "invalid_scope";
	error_description: string;
}

/** The fields of a token request, read from the form body and the Authorization header. */
export interface TokenRequest {
	grantType: string | undefined;
	clientId: string | undefined;
	clientSecret: string | undefined;
	scope: string | undefined;
	/** Whether the client authenticated with HTTP Basic (RFC 6749 §2.3.1), which a 401 must echo. */
	basic: boolean;
}

/** Equal strings, in constant time. */
function sameString(left: string, right: string): boolean {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** A Basic credential half, form-decoded (RFC 6749 §2.3.1); undefined when it does not decode. */
function formDecode(value: string): string | undefined {
	try {
		return decodeURIComponent(value.replace(/\+/g, " "));
	} catch {
		return undefined;
	}
}

/** Reads a token request from a parsed body and the request headers. */
export function readTokenRequest(body: unknown, headers: Headers | undefined): TokenRequest {
	const field = (name: string): string | undefined => {
		if (typeof body !== "object" || body === null) return undefined;
		const value: unknown = Reflect.get(body, name);
		return typeof value === "string" && value !== "" ? value : undefined;
	};
	let clientId = field("client_id");
	let clientSecret = field("client_secret");
	let basic = false;
	const authorization = headers?.get("authorization") ?? "";
	const match = authorization.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
	if (match?.[1]) {
		const decoded = Buffer.from(match[1], "base64").toString("utf8");
		const colon = decoded.indexOf(":");
		if (colon > 0) {
			basic = true;
			clientId = formDecode(decoded.slice(0, colon));
			clientSecret = formDecode(decoded.slice(colon + 1));
		}
	}
	return { grantType: field("grant_type"), clientId, clientSecret, scope: field("scope"), basic };
}

/**
 * Answers a client-credentials token request: an access token for the client's credential, or the
 * OAuth error to send. The client must be a live managed credential of the connection its client id
 * names; the scope asked for, if any, must be within the credential's.
 */
export async function issueAccessToken(
	db: ScimQueryRunner,
	secret: string,
	request: TokenRequest,
	now: Date = new Date(),
): Promise<AccessTokenResponse | OAuthError> {
	if (request.grantType !== "client_credentials") {
		return {
			status: 400,
			error: request.grantType ? "unsupported_grant_type" : "invalid_request",
			error_description: "Only the client_credentials grant is supported.",
		};
	}
	const invalidClient: OAuthError = {
		status: 401,
		error: "invalid_client",
		error_description: "The client id or client secret is not valid.",
	};
	if (!request.clientId || !request.clientSecret) return invalidClient;
	const credential = await authenticateManagedToken(db, secret, request.clientSecret, now);
	if (credential === null || !sameString(credential.connectionId, request.clientId)) return invalidClient;

	let scopes: ScimScope[] = credential.scopes;
	if (request.scope !== undefined) {
		const asked = request.scope.split(/\s+/).filter((scope) => scope !== "");
		if (asked.some((scope) => !isScimScope(scope) || !credential.scopes.includes(scope))) {
			return { status: 400, error: "invalid_scope", error_description: "A requested scope is not granted to this client." };
		}
		scopes = asked.filter(isScimScope);
	}

	const nowSeconds = Math.floor(now.getTime() / 1000);
	const expires = Math.min(nowSeconds + ACCESS_TOKEN_TTL_SECONDS, Math.floor(credential.expiresAt.getTime() / 1000));
	const accessToken = await new jose.SignJWT({ cred: credential.credentialId, scope: scopes.join(" ") })
		.setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
		.setIssuer(ISSUER)
		.setAudience(AUDIENCE)
		.setSubject(credential.connectionId)
		.setIssuedAt(nowSeconds)
		.setExpirationTime(expires)
		.setJti(crypto.randomUUID())
		.sign(signingKey(secret));
	return { access_token: accessToken, token_type: "Bearer", expires_in: expires - nowSeconds, scope: scopes.join(" ") };
}

/** What the plugin's `verifyBearerToken` answers for an access token that verified. */
export interface VerifiedAccessToken {
	connection: { id: string; provisioningDomainId: string };
	credentialId: string;
	scopes: readonly ScimScope[];
	expiresAt: Date;
}

/**
 * Verifies an access token this endpoint issued: its signature, issuer, audience and expiry, and
 * that the credential it was issued for is still live and still belongs to its connection. The
 * scopes are those the token carries and the credential still holds. Null for anything else.
 */
export async function verifyAccessToken(
	db: ScimQueryRunner,
	secret: string,
	token: string,
	now: Date = new Date(),
): Promise<VerifiedAccessToken | null> {
	let payload: jose.JWTPayload;
	try {
		({ payload } = await jose.jwtVerify(token, signingKey(secret), {
			algorithms: ["HS256"],
			issuer: ISSUER,
			audience: AUDIENCE,
			currentDate: now,
		}));
	} catch {
		return null;
	}
	const credentialId = typeof payload.cred === "string" ? payload.cred : null;
	if (credentialId === null || typeof payload.sub !== "string") return null;
	const credential: AuthenticCredential | null = await liveCredential(db, credentialId, now);
	if (credential === null || credential.connectionId !== payload.sub) return null;
	const granted = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
	const scopes = credential.scopes.filter((scope) => granted.includes(scope));
	const tokenExpiry = typeof payload.exp === "number" ? new Date(payload.exp * 1000) : credential.expiresAt;
	return {
		connection: { id: oauthConnectionId(credential.connectionId), provisioningDomainId: credential.provisioningDomainId },
		credentialId,
		scopes,
		expiresAt: tokenExpiry < credential.expiresAt ? tokenExpiry : credential.expiresAt,
	};
}

/**
 * The connection a SCIM bearer (a managed token or an access token) authenticates for, or null.
 * The owner-immunity check uses it to answer 409 only to a caller the plugin would admit.
 */
export async function authenticatedConnectionId(
	db: ScimQueryRunner,
	secret: string,
	authorization: string | null | undefined,
): Promise<string | null> {
	const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
	if (!bearer) return null;
	const managed = await authenticateManagedToken(db, secret, bearer);
	if (managed) return managed.connectionId;
	const access = await verifyAccessToken(db, secret, bearer);
	return access?.connection.id ?? null;
}
