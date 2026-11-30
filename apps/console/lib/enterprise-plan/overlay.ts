// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A pilot on a paid-Pro organization (#8227, ruling of 2026-11-30: pilots are allowed on paid Pro).
//
// The pilot adds Enterprise entitlements for its window and leaves Pro billing UNTOUCHED: the org's
// billing row keeps its live Pro subscription, which its provider's webhook goes on maintaining
// (./plan.ts says why nothing else may write that row). So the pilot is not written to the row at all.
// It is read beside it: `getOrgPlanStanding` (lib/billing/queries.ts), the one billing fact the ee/ plan
// ladder decides entitlements from, answers Enterprise while such a pilot runs. When the pilot ends
// (its grace included), the answer is the row's own again: the org is back on Pro with nothing to undo.
//
// WHAT COUNTS. A `pilot` activation in `active` state whose end plus its 7-day grace is still ahead —
// the same window a pilot on a Hobby org holds Enterprise on its row. Also a contract that converted a
// pilot and is still `scheduled` (its start is ahead, or waits on the Pro handover): a pilot converts
// "in place", so its Enterprise runs on up to the contract's start, as it does for a Hobby org whose
// row the conversion keeps on Enterprise.
//
// Only rows that hold a provider subscription are asked (lib/billing/queries.ts), so an org on Hobby
// or on a staff grant pays no extra read.

import { and, eq, gt, isNotNull, or } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { enterpriseActivation } from "@/lib/db/schema";
import { PILOT_GRACE_DAYS } from "./constants";

/** Whether a pilot (or a contract converting one) puts Enterprise beside the org's Pro at `now`. */
export async function pilotOverlayRunning(db: Db | Tx, orgId: string, now: Date = new Date()): Promise<boolean> {
	const a = enterpriseActivation;
	const graceStart = new Date(now.getTime() - PILOT_GRACE_DAYS * 24 * 60 * 60 * 1000);
	const [row] = await db
		.select({ id: a.id })
		.from(a)
		.where(
			and(
				eq(a.organizationId, orgId),
				or(
					and(eq(a.kind, "pilot"), eq(a.state, "active"), gt(a.termEnd, graceStart)),
					and(eq(a.kind, "contract"), eq(a.state, "scheduled"), isNotNull(a.pilotId), isNotNull(a.activatedAt)),
				),
			),
		)
		.limit(1);
	return row !== undefined;
}
