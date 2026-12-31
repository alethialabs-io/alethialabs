// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A person's "seen up to here" mark, kept on the server (#10665, DECISIONS A-36; team views Q5): the
// newest Activity row the person has seen in an organization, so the "New since your last visit" line
// is the same on a laptop and a phone. The page moves it when the person LEAVES (R-36 Q5); the bell's
// read state (#10700) keeps its own mark under the `notifications` surface.
//
// The mark only moves forward. A tab left open since yesterday that is closed now must not drag the
// line back above rows the person has since seen in another tab, so the write keeps the greater id.
//
// Runs on the service role and names both the person and the org in every statement; the table's own
// RLS (programmables.sql, user AND org) is the second wall. Both functions take the caller's resolved
// SCOPE, not two ids, so the person and org a mark belongs to always come from the session and never
// from a request body.

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { activityLastSeen } from "@/lib/db/schema";
import { LAST_SEEN_SURFACES, type LastSeenSurface } from "@/lib/events/kinds";
import type { ResolvedScope } from "@/lib/authz/types";

/** A person's mark on one surface. */
export interface LastSeenMark {
	lastSeenActivityId: number | null;
	seenAt: Date;
}

/** What a client may send when it leaves the page: the newest row id it showed. */
export const markSeenInputSchema = z.object({
	surface: z.enum(LAST_SEEN_SURFACES),
	lastSeenActivityId: z.number().int().positive().nullable(),
});

/** The input {@link markSeen} takes from a client. */
export type MarkSeenInput = z.infer<typeof markSeenInputSchema>;

/** The person's mark on `surface` in their scope's org, or null when they have never left that page. */
export async function readLastSeen(scope: ResolvedScope, surface: LastSeenSurface): Promise<LastSeenMark | null> {
	const { orgId, userId } = scope;
	const [row] = await getServiceDb()
		.select({ lastSeenActivityId: activityLastSeen.last_seen_activity_id, seenAt: activityLastSeen.seen_at })
		.from(activityLastSeen)
		.where(and(eq(activityLastSeen.org_id, orgId), eq(activityLastSeen.user_id, userId), eq(activityLastSeen.surface, surface)))
		.limit(1);
	return row ?? null;
}

/**
 * Moves the person's mark on a surface to the newest row they were shown. Forward only: a smaller id
 * than the stored one keeps the stored id (and still records the visit time). `input` is parsed here, so
 * a caller may pass a client's body as it came.
 */
export async function markSeen(scope: ResolvedScope, input: unknown): Promise<LastSeenMark> {
	const { orgId, userId } = scope;
	const { surface, lastSeenActivityId } = markSeenInputSchema.parse(input);
	const [row] = await getServiceDb()
		.insert(activityLastSeen)
		.values({ org_id: orgId, user_id: userId, surface, last_seen_activity_id: lastSeenActivityId })
		.onConflictDoUpdate({
			target: [activityLastSeen.org_id, activityLastSeen.user_id, activityLastSeen.surface],
			set: {
				// GREATEST ignores NULL, so a visit that saw no row keeps the stored id.
				last_seen_activity_id: sql`greatest(${activityLastSeen.last_seen_activity_id}, excluded.last_seen_activity_id)`,
				seen_at: sql`now()`,
			},
		})
		.returning({ lastSeenActivityId: activityLastSeen.last_seen_activity_id, seenAt: activityLastSeen.seen_at });
	if (!row) throw new Error("activity_last_seen upsert returned no row");
	return row;
}

/** Whether a row is above the "New since your last visit" line. No mark yet: nothing is marked new. */
export function isNewSince(mark: LastSeenMark | null, activityId: number): boolean {
	return mark?.lastSeenActivityId != null && activityId > mark.lastSeenActivityId;
}
