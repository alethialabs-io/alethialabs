// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The daily cloud re-verify (alert catalogue #12). A cloud account used to be verified only when a
// person asked, so a role deleted or a trust policy edited in the cloud went unnoticed until the next
// deploy failed. This pass re-verifies every connected account not tested in the last day, through
// the same `reverifyConnection` a person's "Test" runs; that path raises and resolves "Cloud account
// failing" (lib/alerts/connection-alerts.ts).
//
// Bounded per pass, oldest test first, so a large fleet spreads over several hourly passes rather
// than hitting every cloud API in one minute. Read off the database clock, so every replica agrees on
// which accounts are due and a restart does not re-verify the fleet.

import { notDemoAccount } from "@/lib/cloud-providers/demo-sweep";
import { and, asc, eq, isNotNull, lt, or, isNull, sql } from "drizzle-orm";
import { reverifyConnection } from "@/lib/cloud-providers/connections";
import type { Db } from "@/lib/db";
import { cloudIdentities } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/** How long a connected account goes untested before the sweep re-verifies it. */
export const REVERIFY_AFTER_HOURS = 24;

/** The most accounts one pass re-verifies. */
export const REVERIFY_BATCH = 25;

const rlog = log.child({ component: "reconcile", reconciler: "cloud-reverify" });

/**
 * Re-verifies up to {@link REVERIFY_BATCH} connected cloud accounts last tested over
 * {@link REVERIFY_AFTER_HOURS} ago. One account's failure never stops the pass. Returns how many it
 * re-verified and how many of those are no longer connected.
 */
export async function sweepCloudReverify(db: Db): Promise<{ reverified: number; failing: number }> {
	const due = await db
		.select({ id: cloudIdentities.id, org_id: cloudIdentities.org_id, user_id: cloudIdentities.user_id })
		.from(cloudIdentities)
		.where(
			and(
				eq(cloudIdentities.is_verified, true),
				isNotNull(cloudIdentities.org_id),
				// A sandbox env's demo-seeded accounts are left alone (lib/cloud-providers/demo-sweep.ts).
				notDemoAccount(),
				or(
					isNull(cloudIdentities.last_tested_at),
					lt(cloudIdentities.last_tested_at, sql`now() - make_interval(hours => ${REVERIFY_AFTER_HOURS})`),
				),
			),
		)
		.orderBy(asc(cloudIdentities.last_tested_at))
		.limit(REVERIFY_BATCH);

	let reverified = 0;
	let failing = 0;
	for (const row of due) {
		if (!row.org_id) continue;
		try {
			const result = await reverifyConnection({ orgId: row.org_id, userId: row.user_id }, row.id);
			reverified += 1;
			if (result.status !== "connected") failing += 1;
		} catch (err) {
			rlog.warn("cloud account re-verify failed", { err, identity_id: row.id, org_id: row.org_id });
		}
	}
	return { reverified, failing };
}
