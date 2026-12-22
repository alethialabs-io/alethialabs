// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connector pairing sweep. Hosted on the supervised reconcile loop (lib/reconcile/loop.ts) as
// `connector-pairing-sweep`, every 15 minutes.
//
// One statement: delete every pairing more than an hour past its redeem window. The hour is the
// sheet's grace — a sheet left open past the window still reads its pairing as `expired` (or keeps
// the ids it received) instead of losing it under the person's eyes. Nothing in a row is secret (the
// code is stored only as a hash; the ids are public), so the sweep is housekeeping, not a control:
// redemption already refuses an expired row in its own WHERE.
//
// Service role, global, no actor: it acts on every org's rows by design and touches nothing but rows
// whose own `expires_at` has long passed. Idempotent under concurrent app instances.

import { lte, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { connectorPairings } from "@/lib/db/schema";

/** What one sweep pass did. A type alias so it is assignable to the heartbeat's result shape. */
export type PairingSweepResult = { deleted: number };

/** Deletes every pairing an hour or more past its window. */
export async function sweepExpiredPairings(db: Db): Promise<PairingSweepResult> {
	const deleted = await db
		.delete(connectorPairings)
		.where(lte(connectorPairings.expires_at, sql`now() - interval '1 hour'`))
		.returning({ id: connectorPairings.id });
	return { deleted: deleted.length };
}
