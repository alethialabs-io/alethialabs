// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#8782): the OAuth-client reaper and the staff list and revoke, against real Postgres.
//
//   · the reaper deletes a dynamic registration older than the age that nothing ever named, and
//     keeps: one a second younger than the age, a CIMD client, a skip-consent client, and a client
//     with an access token, a refresh token, a consent or a grant — expired or revoked ones too;
//   · a second run deletes nothing (idempotent);
//   · the staff list shows how each client registered and its newest token;
//   · a staff revoke disables the client, revokes every live grant (keeping the rows), deletes its
//     tokens and empties its consents — and the reaper still never touches it afterwards.
//
// The reaper is run at a `now` far in the future relative to the seeded rows' created_at, which is
// set explicitly per row, so other rows in a shared test database are only ever reaped if they are
// themselves reapable — every assertion is about this file's own client ids.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { OAUTH_CLIENT_REAP_AGE_MS, reapUnusedDynamicClients } from "@/lib/agents/oauth-client-reaper";
import { listOAuthClients, revokeOAuthClient } from "@/lib/agents/oauth-clients";
import { getServiceDb } from "@/lib/db";
import { agentOauthGrants, oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken, user } from "@/lib/db/schema";
import { describeIfDb } from "./db";

const TAG = randomUUID().slice(0, 8);
const PERSON = randomUUID();
const ORG = randomUUID();
const NOW = new Date();
/** Registered just past the reap age: reapable when nothing names it. */
const OLD = new Date(NOW.getTime() - OAUTH_CLIENT_REAP_AGE_MS - 60_000);
/** Registered one second inside the reap age. */
const YOUNG = new Date(NOW.getTime() - OAUTH_CLIENT_REAP_AGE_MS + 1_000);
const PAST = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);

const C = {
	unused: `dyn-unused-${TAG}`,
	young: `dyn-young-${TAG}`,
	cimd: `https://agent-${TAG}.example.test/client.json`,
	skip: `dyn-skip-${TAG}`,
	accessExpired: `dyn-access-${TAG}`,
	refreshRevoked: `dyn-refresh-${TAG}`,
	consentOnly: `dyn-consent-${TAG}`,
	revokedGrant: `dyn-grant-${TAG}`,
	live: `dyn-live-${TAG}`,
};
const ALL = Object.values(C);

/** Inserts a consent of PERSON's for `clientId` and a grant on it (revoked when asked). */
async function grantTo(clientId: string, revoked: boolean): Promise<void> {
	const db = getServiceDb();
	const [consent] = await db.insert(oauthConsent).values({ clientId, userId: PERSON, scopes: ["openid", "read"] }).returning({ id: oauthConsent.id });
	await db.insert(agentOauthGrants).values({
		consent_id: consent.id,
		org_id: ORG,
		user_id: PERSON,
		client_id: clientId,
		scopes: ["read"],
		revoked_at: revoked ? PAST : null,
	});
}

/** The ids among this file's clients that still exist. */
async function surviving(): Promise<string[]> {
	const rows = await getServiceDb().select({ clientId: oauthClient.clientId }).from(oauthClient).where(inArray(oauthClient.clientId, ALL));
	return rows.map((r) => r.clientId).sort();
}

describeIfDb("OAuth client reaper and staff revoke", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(user).values({ id: PERSON, name: "Reaper Person", email: `reaper-${PERSON}@example.test` });
		await db.insert(oauthClient).values(
			ALL.map((clientId) => ({
				clientId,
				name: clientId,
				redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
				createdAt: clientId === C.young ? YOUNG : OLD,
				clientDiscoveryId: clientId === C.cimd ? "cimd" : null,
				skipConsent: clientId === C.skip ? true : null,
			})),
		);
		await db
			.insert(oauthRefreshToken)
			.values({ token: `r-${TAG}`, clientId: C.refreshRevoked, userId: PERSON, expiresAt: PAST, revoked: PAST, scopes: ["read"] });
		await db.insert(oauthAccessToken).values({ token: `a-${TAG}`, clientId: C.accessExpired, userId: PERSON, expiresAt: PAST, scopes: ["read"] });
		await db.insert(oauthConsent).values({ clientId: C.consentOnly, userId: PERSON, scopes: [] });
		await grantTo(C.revokedGrant, true);
		await grantTo(C.live, false);
		await db.insert(oauthAccessToken).values({ token: `a-live-${TAG}`, clientId: C.live, userId: PERSON, expiresAt: NOW, scopes: ["read"] });
		await db.insert(oauthRefreshToken).values({ token: `r-live-${TAG}`, clientId: C.live, userId: PERSON, expiresAt: NOW, scopes: ["read"] });
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(agentOauthGrants).where(inArray(agentOauthGrants.client_id, ALL));
		await db.delete(oauthAccessToken).where(inArray(oauthAccessToken.clientId, ALL));
		await db.delete(oauthRefreshToken).where(inArray(oauthRefreshToken.clientId, ALL));
		await db.delete(oauthConsent).where(inArray(oauthConsent.clientId, ALL));
		await db.delete(oauthClient).where(inArray(oauthClient.clientId, ALL));
		await db.delete(user).where(eq(user.id, PERSON));
	});

	it("lists how each client registered and its newest token", async () => {
		const seen = new Map<string, Awaited<ReturnType<typeof listOAuthClients>>["clients"][number]>();
		let cursor: string | null = null;
		const { keysetCursorSchema } = await import("@/lib/queries/keyset");
		do {
			const position = cursor === null ? undefined : keysetCursorSchema().parse(cursor);
			const page = await listOAuthClients({ cursor: position, limit: 100 });
			for (const c of page.clients) if (ALL.includes(c.clientId)) seen.set(c.clientId, c);
			cursor = page.nextCursor;
		} while (cursor !== null && seen.size < ALL.length);
		expect(seen.get(C.cimd)?.registration).toBe("cimd");
		expect(seen.get(C.live)).toMatchObject({ registration: "dynamic", liveGrants: 1, redirectHosts: ["claude.ai"] });
		expect(seen.get(C.live)?.lastTokenIssuedAt).not.toBeNull();
		expect(seen.get(C.unused)?.lastTokenIssuedAt).toBeNull();
	});

	it("reaps only the old, never-used dynamic registration, and nothing on a second run", async () => {
		await reapUnusedDynamicClients(NOW);
		expect(await surviving()).toEqual(ALL.filter((c) => c !== C.unused).sort());
		await reapUnusedDynamicClients(NOW);
		expect(await surviving()).toEqual(ALL.filter((c) => c !== C.unused).sort());
	});

	it("revokes a client: disabled, grants revoked and kept, tokens deleted, consents emptied", async () => {
		const result = await revokeOAuthClient(C.live);
		expect(result).toEqual({
			ok: true,
			clientId: C.live,
			disabledNow: true,
			grantsRevoked: 1,
			accessTokensDeleted: 1,
			refreshTokensDeleted: 1,
			consentsEmptied: 1,
		});
		const db = getServiceDb();
		const [client] = await db.select({ disabled: oauthClient.disabled }).from(oauthClient).where(eq(oauthClient.clientId, C.live));
		expect(client?.disabled).toBe(true);
		const grants = await db.select({ revoked: agentOauthGrants.revoked_at }).from(agentOauthGrants).where(eq(agentOauthGrants.client_id, C.live));
		expect(grants).toHaveLength(1);
		expect(grants[0]?.revoked).not.toBeNull();
		const consents = await db.select({ scopes: oauthConsent.scopes }).from(oauthConsent).where(eq(oauthConsent.clientId, C.live));
		expect(consents.map((c) => c.scopes)).toEqual([[]]);
		// A revoked client keeps its grant and consent rows, so the reaper still never takes it.
		await reapUnusedDynamicClients(NOW);
		expect(await surviving()).toContain(C.live);
	});

	it("revoking again changes nothing and says so; an unknown client is not found", async () => {
		expect(await revokeOAuthClient(C.live)).toEqual({
			ok: true,
			clientId: C.live,
			disabledNow: false,
			grantsRevoked: 0,
			accessTokensDeleted: 0,
			refreshTokensDeleted: 0,
			consentsEmptied: 0,
		});
		expect(await revokeOAuthClient(`missing-${TAG}`)).toEqual({ ok: false, reason: "not_found" });
	});
});
