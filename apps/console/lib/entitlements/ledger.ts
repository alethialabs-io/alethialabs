// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read half of the entitlements ledger (lib/db/schema/entitlement-grant.ts): the grants in force
// for one organization at one instant. Core states the facts; what they change about an organization's
// entitlements is decided in ee/ (ee/src/entitlements/compose.ts), which reaches this read through
// `CoreContext.plans.grants`, the way it reaches the billing row through `plans.standing`.
//
// The table is service-role only, so this reads through getServiceDb(). The organization id is the
// resolved scope's, never user input.

import { and, asc, eq, gt, isNull, lte, or } from "drizzle-orm";
import { getServiceDb, type Tx } from "@/lib/db";
import {
	type EntitlementGrantEffect,
	type EntitlementGrantSource,
	type EntitlementIncidentKind,
	entitlementGrant,
} from "@/lib/db/schema";
import type { FeatureKey } from "@repo/plan-catalog";

/** One grant as composition reads it: the feature, what it does, and where it came from. */
export interface LedgerGrant {
	readonly id: string;
	readonly featureKey: FeatureKey;
	readonly effect: EntitlementGrantEffect;
	/** The limit a `raise_limit` raises to; null lifts the limit (and is always null on a switch). */
	readonly amount: number | null;
	readonly source: EntitlementGrantSource;
	readonly incident: EntitlementIncidentKind | null;
	readonly validFrom: Date;
	readonly validUntil: Date | null;
}

/**
 * The grants in force for `orgId` at `now`: not revoked, started, and not yet ended. Oldest first, so
 * composition is deterministic. A failed read REJECTS: the caller must never compose from a partial or
 * missing ledger, because a dropped switch-off is a feature left on that staff turned off.
 */
export async function readLiveGrants(orgId: string, now: Date = new Date(), tx?: Tx): Promise<LedgerGrant[]> {
	const g = entitlementGrant;
	return (tx ?? getServiceDb())
		.select({
			id: g.id,
			featureKey: g.featureKey,
			effect: g.effect,
			amount: g.amount,
			source: g.source,
			incident: g.incident,
			validFrom: g.validFrom,
			validUntil: g.validUntil,
		})
		.from(g)
		.where(
			and(
				eq(g.organizationId, orgId),
				isNull(g.revokedAt),
				lte(g.validFrom, now),
				or(isNull(g.validUntil), gt(g.validUntil, now)),
			),
		)
		.orderBy(asc(g.validFrom), asc(g.id));
}

/**
 * Whether staff have switched `featureKey` off for `orgId` right now (a live staff `disable` grant):
 * what the pages read to say "paused by Alethia during an incident" instead of offering an upgrade or
 * a silent wait. Service-role read, like {@link readLiveGrants}; `orgId` must be the caller's
 * resolved organization.
 */
export async function staffSwitchedOff(orgId: string, featureKey: FeatureKey, now: Date = new Date()): Promise<boolean> {
	const grants = await readLiveGrants(orgId, now);
	return grants.some((g) => g.featureKey === featureKey && g.effect === "disable" && g.source === "staff");
}
