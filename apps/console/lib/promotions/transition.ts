// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one write path of `environment_promotions.status` (PX-L5c, #9389): an EVENT of the declared
// promotion machine (lib/state-machines/promotion.ts), applied as a compare-and-set.
//
// `transitionPromotion(db, where, "cancel", patch)` writes the event's `to` — with the caller's other
// columns — only on rows that match `where` AND whose status is still in the event's from-set. A row
// that already moved on is left alone and the call answers false, so a late or concurrent writer can
// never move a promotion out of a state it has left (a DEPLOY success onto a CANCELLED promotion, a
// cancel onto a SUCCEEDED one). Callers decide what a lost race means for them.
//
// Keep this module free of lib/auth and lib/authz/guard: lib/promotions/lifecycle.ts imports it, and
// tests/lib/promotions/lifecycle-import.test.ts holds that module's import graph to that line.

import { and, inArray, type SQL } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { environmentPromotions } from "@/lib/db/schema";
import { PROMOTION_EVENTS, type PromotionEvent } from "@/lib/state-machines/promotion";

/** A handle that can update a promotion: the service DB or an actor-scoped transaction. */
export type PromotionDb = Pick<Db, "update"> | Pick<Tx, "update">;

/** The columns a transition may write besides the status (which the event decides). */
export type PromotionPatch = Omit<Partial<typeof environmentPromotions.$inferInsert>, "id" | "status">;

/**
 * Applies `event` to the promotions `where` selects: writes the event's target and `patch`, but only
 * on a row whose status is in the event's from-set. Returns whether a row moved.
 */
export async function transitionPromotion(
	db: PromotionDb,
	where: SQL | undefined,
	event: PromotionEvent,
	patch: PromotionPatch = {},
): Promise<boolean> {
	const t = PROMOTION_EVENTS[event];
	const result = await db
		.update(environmentPromotions)
		.set({ ...patch, status: t.to, updated_at: patch.updated_at ?? new Date() })
		.where(and(where, inArray(environmentPromotions.status, [...t.from])));
	// postgres-js answers an UPDATE with the number of rows it changed. Read defensively: a caller's
	// test double that resolves nothing reads as "nothing moved", never as a crash.
	return (result?.count ?? 0) > 0;
}
