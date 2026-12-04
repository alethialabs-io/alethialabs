// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The staff view of the MCP authorization server's registered OAuth clients (#8782): list them, and
// revoke one. Reached only through the operator-plane routes under
// app/api/internal/platform/oauth-clients/, which hold the gate; nothing here checks who is asking.
//
// HOW A CLIENT REGISTERED. A client that arrived through a Client ID Metadata Document carries
// `client_discovery_id` (the cimd() plugin sets it); every other row came through Dynamic Client
// Registration (`/oauth2/register`, #8777), because the console serves no other way to create a
// client (lib/auth/index.ts, DISABLED_AUTH_PATHS).
//
// REVOKING is a person's disconnect (lib/agents/grants.ts) applied to every person at once, plus
// the client itself turned off:
//   · the client is marked `disabled`, so the provider refuses it at authorize, token and
//     introspection, and a re-registration under the same id cannot happen (ids are generated);
//   · every live consent grant to it is revoked (`revoked_at`, the row kept for the audit trail),
//     which is what refuses an access token the client already holds on its very next MCP request
//     (lib/ai/mcp/actor.ts reads the grant on every request) — deleting token rows alone would not,
//     because an access token is a JWT that verifies without its row;
//   · its access and refresh tokens are deleted;
//   · its consents are emptied of scopes rather than deleted, because a grant row references its
//     consent with ON DELETE CASCADE, so deleting the consent would delete the audit trail too.
// All of it in one transaction, and it is idempotent: revoking a revoked client changes nothing
// and says so.

import "server-only";
import { and, count, eq, isNotNull, isNull, max, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { agentOauthGrants, oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from "@/lib/db/schema";
import {
	type KeysetPosition,
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetPageInput,
	keysetSortKey,
} from "@/lib/queries/keyset";

/** How a client came to be registered. */
export const OAUTH_CLIENT_REGISTRATIONS = ["cimd", "dynamic"] as const;
export type OAuthClientRegistration = (typeof OAUTH_CLIENT_REGISTRATIONS)[number];

/** The list route's query: an optional registration filter and the console keyset page. */
export const listOAuthClientsInput = z.object({
	registration: z.enum(OAUTH_CLIENT_REGISTRATIONS).optional(),
	...keysetPageInput("uuid"),
});

/** The revoke route's body. A client id is text (a CIMD client's id is its document URL). */
export const revokeOAuthClientInput = z.object({
	clientId: z.string().trim().min(1).max(2048),
});

/** A registered client as staff read it. Its secret, keys and raw metadata are never part of it. */
export interface StaffOAuthClientView {
	clientId: string;
	name: string | null;
	clientUri: string | null;
	registration: OAuthClientRegistration;
	/** The distinct hosts of its redirect URIs; a URI that does not parse is left out. */
	redirectHosts: string[];
	disabled: boolean;
	createdAt: string | null;
	/** The newest access or refresh token issued to it, or null when it never got one. */
	lastTokenIssuedAt: string | null;
	/** How many people's consent grants to it are live. */
	liveGrants: number;
}

/** What a revoke did. Every count is zero when the client was already fully revoked. */
export type RevokeOAuthClientResult =
	| {
			ok: true;
			clientId: string;
			/** True when this call turned the client off; false when it was already disabled. */
			disabledNow: boolean;
			grantsRevoked: number;
			accessTokensDeleted: number;
			refreshTokensDeleted: number;
			consentsEmptied: number;
	  }
	| { ok: false; reason: "not_found" };

/** The registration kind a row's discovery tag implies (see the header). */
export function registrationOf(clientDiscoveryId: string | null): OAuthClientRegistration {
	return clientDiscoveryId ? "cimd" : "dynamic";
}

/** The distinct hosts of `uris`, in first-seen order; a value that is not a URL is skipped. */
export function redirectHostsOf(uris: readonly string[]): string[] {
	const hosts = new Set<string>();
	for (const uri of uris) {
		try {
			hosts.add(new URL(uri).host);
		} catch {
			// Not a URL: the registration policy refuses these today, and a host we cannot name is not shown.
		}
	}
	return [...hosts];
}

/**
 * Renders the correlated subqueries below. They are built as queries, not as raw `sql` text, on
 * purpose: in the select list of a single-table query drizzle renders a bare column reference
 * UNQUALIFIED, so a raw `${oauthAccessToken.clientId} = ${oauthClient.clientId}` came out as
 * `"client_id" = "client_id"` — the token table compared with itself, every token of every client
 * counted for each row. A query builder's own WHERE always qualifies its columns.
 */
const qb = new QueryBuilder({ casing: "snake_case" });

/** The newest token issued to the row's client: the later of its newest access and refresh token. */
export const lastTokenIssuedAt = sql`greatest(
	(${qb.select({ at: max(oauthAccessToken.createdAt) }).from(oauthAccessToken).where(eq(oauthAccessToken.clientId, oauthClient.clientId))}),
	(${qb.select({ at: max(oauthRefreshToken.createdAt) }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, oauthClient.clientId))})
)`.mapWith(oauthAccessToken.createdAt);

/** How many live consent grants the row's client has. */
export const liveGrantCount = sql`(${qb
	.select({ n: count() })
	.from(agentOauthGrants)
	.where(and(eq(agentOauthGrants.client_id, oauthClient.clientId), isNull(agentOauthGrants.revoked_at)))})`.mapWith(Number);

/** The list's sort key: registration time, ms-truncated (lib/queries/keyset.ts). */
const sortKey = keysetSortKey(oauthClient.createdAt);

/**
 * Registered clients, newest first, one keyset page at a time. Answers the page's clients and the
 * cursor of the next page (null on the last).
 */
export async function listOAuthClients(input: {
	registration?: OAuthClientRegistration;
	cursor?: KeysetPosition;
	limit: number;
}): Promise<{ clients: StaffOAuthClientView[]; nextCursor: string | null }> {
	const filters = [keysetAfter(sortKey, oauthClient.id, input.cursor)];
	if (input.registration === "cimd") filters.push(isNotNull(oauthClient.clientDiscoveryId));
	if (input.registration === "dynamic") filters.push(isNull(oauthClient.clientDiscoveryId));
	const rows = await getServiceDb()
		.select({
			id: oauthClient.id,
			clientId: oauthClient.clientId,
			name: oauthClient.name,
			uri: oauthClient.uri,
			discovery: oauthClient.clientDiscoveryId,
			redirectUris: oauthClient.redirectUris,
			disabled: oauthClient.disabled,
			createdAt: oauthClient.createdAt,
			lastTokenIssuedAt,
			liveGrants: liveGrantCount,
		})
		.from(oauthClient)
		.where(and(...filters))
		.orderBy(...keysetOrderBy(sortKey, oauthClient.id))
		.limit(keysetFetchLimit(input.limit));
	const page = keysetPage(rows, input.limit, (r) => ({ at: r.createdAt ?? new Date(0), id: r.id }));
	return {
		clients: page.rows.map((r) => ({
			clientId: r.clientId,
			name: r.name,
			clientUri: r.uri,
			registration: registrationOf(r.discovery),
			redirectHosts: redirectHostsOf(r.redirectUris),
			disabled: r.disabled === true,
			createdAt: r.createdAt?.toISOString() ?? null,
			lastTokenIssuedAt: r.lastTokenIssuedAt?.toISOString() ?? null,
			liveGrants: r.liveGrants,
		})),
		nextCursor: page.nextCursor,
	};
}

/** Revokes client `clientId` (see the header): disables it, revokes its grants, deletes its tokens, empties its consents. */
export async function revokeOAuthClient(clientId: string): Promise<RevokeOAuthClientResult> {
	return getServiceDb().transaction(async (tx) => {
		// Lock the row first, so a concurrent revoke or reap of the same client waits for this one.
		const [client] = await tx
			.select({ disabled: oauthClient.disabled })
			.from(oauthClient)
			.where(eq(oauthClient.clientId, clientId))
			.for("update");
		if (!client) return { ok: false, reason: "not_found" };
		const disabledNow = client.disabled !== true;
		if (disabledNow) {
			await tx.update(oauthClient).set({ disabled: true, updatedAt: sql`now()` }).where(eq(oauthClient.clientId, clientId));
		}
		const grants = await tx
			.update(agentOauthGrants)
			.set({ revoked_at: sql`now()`, updated_at: sql`now()` })
			.where(and(eq(agentOauthGrants.client_id, clientId), isNull(agentOauthGrants.revoked_at)))
			.returning({ id: agentOauthGrants.id });
		// Access tokens first: they reference refresh tokens.
		const access = await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.clientId, clientId)).returning({ id: oauthAccessToken.id });
		const refresh = await tx
			.delete(oauthRefreshToken)
			.where(eq(oauthRefreshToken.clientId, clientId))
			.returning({ id: oauthRefreshToken.id });
		const consents = await tx
			.update(oauthConsent)
			.set({ scopes: [], updatedAt: sql`now()` })
			.where(and(eq(oauthConsent.clientId, clientId), sql`cardinality(${oauthConsent.scopes}) > 0`))
			.returning({ id: oauthConsent.id });
		return {
			ok: true,
			clientId,
			disabledNow,
			grantsRevoked: grants.length,
			accessTokensDeleted: access.length,
			refreshTokensDeleted: refresh.length,
			consentsEmptied: consents.length,
		};
	});
}
