// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Reading a managed SCIM credential the way the plugin does, for the two places this module must
// authenticate one itself: the OAuth token endpoint (where the credential is the client secret)
// and the owner-immunity check (which answers 409 only to an authenticated caller).
//
// The plugin's own verifier is not exported, so its rule is restated here at the version this
// package pins (`@better-auth/scim` 1.7.29, `verifyManagedSCIMBearerToken`): the token is
// `<credentialId>.<secret>`; the row is found by `credential_id`; it must be hash version `v1`,
// `active` and unexpired, its connection `active`; and its `token_digest` is the HMAC-SHA-256 of
// the whole token under the instance digest secret, base64url without padding. A token that fails
// any of these is not authentic. Integration test scim-oauth issues a credential through the
// plugin and authenticates it here, so a plugin upgrade that changes the rule fails that test.

import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { date, type ScimQueryRunner, str } from "./rows";

/** The scopes a SCIM credential can carry (the plugin's `SCIMScope`). */
export const SCIM_SCOPES = ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"] as const;

/** One SCIM scope. */
export type ScimScope = (typeof SCIM_SCOPES)[number];

/** Whether `value` is a SCIM scope. */
export function isScimScope(value: string): value is ScimScope {
	return SCIM_SCOPES.some((scope) => scope === value);
}

/** The digest version the plugin writes at 1.7.29. */
const HASH_VERSION = "v1";

/** A managed credential that authenticated, with the connection it belongs to. */
export interface AuthenticCredential {
	credentialId: string;
	/** The connection's public id (`ba_scim_connection_…`), which is also the OAuth `client_id`. */
	connectionId: string;
	/** The organization the connection provisions into. */
	provisioningDomainId: string;
	scopes: ScimScope[];
	expiresAt: Date;
}

/** The credential id a managed token names, or null when it is not one. */
export function managedCredentialId(token: string): string | null {
	return token.match(/^(ba_scim_credential_[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/)?.[1] ?? null;
}

/** The plugin's digest of a managed token under the instance secret. */
export function managedTokenDigest(secret: string, token: string): string {
	return createHmac("sha256", secret).update(token).digest("base64url");
}

/** Whether two digests are equal, in constant time. */
function sameDigest(left: string, right: string): boolean {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The scopes a credential row stores (a JSON array); only the known ones are kept. */
export function parseScopes(serialized: string): ScimScope[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.filter((scope): scope is ScimScope => typeof scope === "string" && isScimScope(scope));
}

/** A live credential row by id, with its connection, or null when it is not live. */
export async function liveCredential(
	db: ScimQueryRunner,
	credentialId: string,
	now: Date = new Date(),
): Promise<(AuthenticCredential & { tokenDigest: string }) | null> {
	const rows = await db.execute(sql`
		select c.credential_id, c.token_digest, c.serialized_scopes, c.expires_at,
		       mc.connection_id, mc.provisioning_domain_id
		  from scim_managed_credential c
		  join scim_managed_connection mc on mc.id = c.connection_record_id
		 where c.credential_id = ${credentialId}
		   and c.hash_version = ${HASH_VERSION}
		   and c.status = 'active'
		   and c.expires_at > ${now.toISOString()}::timestamptz
		   and mc.status = 'active'
		 limit 1
	`);
	const row: unknown = rows[0];
	if (row === undefined) return null;
	const what = "managed credential";
	return {
		credentialId: str(row, "credential_id", what),
		tokenDigest: str(row, "token_digest", what),
		connectionId: str(row, "connection_id", what),
		provisioningDomainId: str(row, "provisioning_domain_id", what),
		scopes: parseScopes(str(row, "serialized_scopes", what)),
		expiresAt: date(row, "expires_at", what),
	};
}

/**
 * Authenticates a managed SCIM token as the plugin would: the live credential it names, when the
 * token's digest is the stored one; otherwise null.
 */
export async function authenticateManagedToken(
	db: ScimQueryRunner,
	secret: string,
	token: string,
	now: Date = new Date(),
): Promise<AuthenticCredential | null> {
	const credentialId = managedCredentialId(token);
	if (credentialId === null) return null;
	const credential = await liveCredential(db, credentialId, now);
	if (credential === null) return null;
	if (!sameDigest(managedTokenDigest(secret, token), credential.tokenDigest)) return null;
	const { tokenDigest: _digest, ...authentic } = credential;
	return authentic;
}
