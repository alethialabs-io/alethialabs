// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The per-account daily ceiling on organization creates (#8080): `abuseLimit("org_creates_per_account_daily")`.
//
// WHERE IT BINDS. Better Auth's `/organization/create` is the one HTTP way to create an organization:
// the create-a-team sheet, the paid create-a-team setup and the gift and guest-pass chooser all call it
// from the browser. The `/api/auth` catch-all route runs each such request through `runLimitedOrgCreate`.
// The organization made for a new account at sign-up is provisioned server-side
// (lib/auth/onboarding.ts) and never passes through the route, so it is not counted.
//
// HOW IT COUNTS. One hit per create in the shared bucket table (`lib/rate-limit.ts` `checkRateLimit`),
// keyed on the account id, in fixed windows of one day — on the database clock, so a window is one UTC
// day. Better Auth's own limiter cannot express this: its buckets are keyed on the client address and
// path, not on who is signed in. A create that does not produce an organization (a taken slug, a
// refused hook, a server error) gives its hit back, so typing a taken slug twice costs nothing.
//
// FAILS CLOSED. When the bucket store cannot answer, the create is refused with the same response as
// a full day; the create would have needed the same database.

import { and, eq, sql } from "drizzle-orm";
import { abuseLimit } from "@/lib/abuse/limits";
import { ORG_CREATE_LIMIT_CODE, ORG_CREATE_LIMIT_MESSAGE } from "@/lib/abuse/org-create-limit-copy";
import { getServiceDb } from "@/lib/db";
import { rateLimitBuckets } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { checkRateLimit } from "@/lib/rate-limit";

/** One counting window: a day, so windows start at 00:00 UTC. */
export const ORG_CREATE_WINDOW_MS = 86_400_000;


/** The bucket key one account's creates are counted under. */
export function orgCreateKey(userId: string): string {
	return `org-create:account:${userId}`;
}

/** Counts one create for `userId`. False when today's ceiling is already reached, or the store failed. */
export async function reserveOrgCreate(userId: string): Promise<boolean> {
	const result = await checkRateLimit(
		orgCreateKey(userId),
		abuseLimit("org_creates_per_account_daily"),
		ORG_CREATE_WINDOW_MS,
	);
	return result.ok;
}

/**
 * Gives back one create counted for `userId` in the current window — for a create that made no
 * organization. Never below zero. The window is computed exactly as `checkRateLimit` computes it.
 */
export async function releaseOrgCreate(userId: string): Promise<void> {
	const windowStart = sql`to_timestamp(floor(extract(epoch from now()) * 1000 / ${ORG_CREATE_WINDOW_MS}::numeric) * ${ORG_CREATE_WINDOW_MS}::numeric / 1000)`;
	await getServiceDb()
		.update(rateLimitBuckets)
		.set({ hits: sql`greatest(${rateLimitBuckets.hits} - 1, 0)` })
		.where(and(eq(rateLimitBuckets.key, orgCreateKey(userId)), eq(rateLimitBuckets.window_start, windowStart)));
}

/** The 429 a create over the ceiling is answered with, in Better Auth's error shape (`code`, `message`). */
export function orgCreateLimitResponse(): Response {
	return Response.json({ code: ORG_CREATE_LIMIT_CODE, message: ORG_CREATE_LIMIT_MESSAGE }, { status: 429 });
}

/**
 * Runs one `/organization/create` for `userId` under the ceiling: refused with
 * {@link orgCreateLimitResponse} when today's is reached, otherwise counted, and given back when the
 * create's response is not a success. A request with no signed-in account (`userId` null) is passed
 * straight through, so Better Auth answers it with its own 401.
 */
export async function runLimitedOrgCreate(userId: string | null, run: () => Promise<Response>): Promise<Response> {
	if (userId === null) return run();
	if (!(await reserveOrgCreate(userId))) return orgCreateLimitResponse();
	let response: Response;
	try {
		response = await run();
	} catch (error) {
		await giveBack(userId);
		throw error;
	}
	if (!response.ok) await giveBack(userId);
	return response;
}

/** {@link releaseOrgCreate}, reported and swallowed: the create's own answer still reaches the caller. */
async function giveBack(userId: string): Promise<void> {
	try {
		await releaseOrgCreate(userId);
	} catch (error) {
		log.error("[abuse] an organization create failed and its counted place could not be given back", {
			user_id: userId,
			err: error,
		});
	}
}
