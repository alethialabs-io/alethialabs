// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Reaps dynamically registered OAuth clients that were never used (#8782). Dynamic Client
// Registration (#8777) is open to callers who are not signed in, and claude.ai registers a new
// client on every fresh connection, so `oauth_client` grows with every abandoned attempt.
//
// WHAT IS REAPED. A client is deleted only when ALL of these hold, in the same statement that
// deletes it:
//   · it registered dynamically (no `client_discovery_id`; a CIMD client is the publisher's, and
//     its row is a cache the cimd() plugin refreshes);
//   · it is not marked `skip_consent` (only a deliberate server-side act can set that);
//   · it registered more than {@link OAUTH_CLIENT_REAP_AGE_MS} ago;
//   · it has NO access token, NO refresh token, NO consent and NO consent grant — live, expired or
//     revoked alike. Any of those means a person authorized it at some point; such a client is
//     never reaped, only revoked by staff (lib/agents/oauth-clients.ts).
// An authorization code in flight lives in the `verification` table with no reference to the
// client, but it expires after minutes, far inside the age threshold.
//
// SAFE UNDER RACES AND REPEATS. One DELETE carries every condition, so a client that gets its
// first token between a read and a delete cannot be lost to a stale read. The candidates are
// locked `FOR UPDATE SKIP LOCKED`, so two console instances ticking together split the work, and a
// token insert that lands while a row is locked makes the delete fail on the token's foreign key
// rather than orphan it — the tick errors, is logged by superviseLoop, and the next tick sees the
// client as used. Running it twice deletes nothing the second time.
//
// It runs in-process like the console's other sweepers (registerLoop + superviseLoop, booted from
// instrumentation.ts), and reports counts only — never a client id, name or redirect URI.

import "server-only";
import { and, eq, inArray, isNull, lt, notExists, type SQL, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { getServiceDb } from "@/lib/db";
import { agentOauthGrants, oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from "@/lib/db/schema";
import { registerLoop, superviseLoop } from "@/lib/observability/heartbeats";
import { log } from "@/lib/observability/log";

/**
 * How old an unused dynamic registration must be before it is reaped: 7 days.
 *
 * Why this long: a client that will be used gets its first token within minutes of registering
 * (claude.ai registers, then immediately sends the person through sign-in and consent). The only
 * reason to wait at all is a person who started connecting and stopped half-way — at the sign-in
 * page, at an SSO prompt, waiting on an invitation — and comes back to the same tab later; a week
 * covers a weekend and a holiday Monday with room to spare. Why not longer: an unused row is
 * harmless but unbounded, and the table is only worth a staff list while abandoned attempts do not
 * swamp it. A reaped client that does come back is told `invalid_client` and re-registers.
 */
export const OAUTH_CLIENT_REAP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How often the reaper runs. Hourly: the threshold is days, so nothing is gained by running more often. */
export const OAUTH_CLIENT_REAP_INTERVAL_MS = 60 * 60 * 1000;

/** At most this many clients are deleted per tick; a backlog drains over the following ticks. */
export const OAUTH_CLIENT_REAP_BATCH = 500;

/** Stable supervision id (lib/observability/heartbeats.ts). */
export const OAUTH_CLIENT_REAPER_LOOP_ID = "oauth-client-reaper";

/** What one tick reports to /health and the log. Counts only. */
export interface OAuthClientReapResult {
	reaped: number;
}

/** The instant before which an unused dynamic registration is reaped, for a tick at `now`. */
export function oauthClientReapCutoff(now: Date): Date {
	return new Date(now.getTime() - OAUTH_CLIENT_REAP_AGE_MS);
}

/** Renders the subqueries below; nested in a database query, they are rendered by that query's dialect. */
const qb = new QueryBuilder({ casing: "snake_case" });

/**
 * The reap rule as one predicate over `oauth_client` (see the header): dynamically registered, not
 * marked skip-consent, registered before {@link oauthClientReapCutoff}`(now)`, and never named by an
 * access token, refresh token, consent or consent grant. Pure, so the rule is pinned by rendering it.
 */
export function reapableClientWhere(now: Date): SQL | undefined {
	return and(
		isNull(oauthClient.clientDiscoveryId),
		sql`${oauthClient.skipConsent} is not true`,
		lt(oauthClient.createdAt, oauthClientReapCutoff(now)),
		notExists(qb.select({ one: sql`1` }).from(oauthAccessToken).where(eq(oauthAccessToken.clientId, oauthClient.clientId))),
		notExists(qb.select({ one: sql`1` }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, oauthClient.clientId))),
		notExists(qb.select({ one: sql`1` }).from(oauthConsent).where(eq(oauthConsent.clientId, oauthClient.clientId))),
		notExists(qb.select({ one: sql`1` }).from(agentOauthGrants).where(eq(agentOauthGrants.client_id, oauthClient.clientId))),
	);
}

/** Deletes up to {@link OAUTH_CLIENT_REAP_BATCH} reapable clients (see the header) as of `now`; answers how many. */
export async function reapUnusedDynamicClients(now: Date = new Date()): Promise<OAuthClientReapResult> {
	const db = getServiceDb();
	const candidates = db
		.select({ id: oauthClient.id })
		.from(oauthClient)
		.where(reapableClientWhere(now))
		.orderBy(oauthClient.createdAt)
		.limit(OAUTH_CLIENT_REAP_BATCH)
		.for("update", { skipLocked: true });
	const deleted = await db.delete(oauthClient).where(inArray(oauthClient.id, candidates)).returning({ id: oauthClient.id });
	const reaped = deleted.length;
	if (reaped > 0) log.info("[oauth-clients] reaped unused dynamic registrations", { reaped });
	return { reaped };
}

declare global {
	var __alethiaOAuthClientReaper: ReturnType<typeof setInterval> | undefined;
}

/** Starts the hourly reaper (idempotent across HMR); heartbeat-supervised so /health sees it tick. */
export function startOAuthClientReaper(): void {
	if (globalThis.__alethiaOAuthClientReaper) return;
	if (!process.env.ALETHIA_DATABASE_URL) return; // no database configured yet
	registerLoop(OAUTH_CLIENT_REAPER_LOOP_ID, { intervalMs: OAUTH_CLIENT_REAP_INTERVAL_MS });
	globalThis.__alethiaOAuthClientReaper = setInterval(() => {
		void superviseLoop(OAUTH_CLIENT_REAPER_LOOP_ID, () => reapUnusedDynamicClients());
	}, OAUTH_CLIENT_REAP_INTERVAL_MS);
}
