// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which regions an account cannot use, from what its capability sync recorded. Pure, so the rule is
// tested without a database; lib/queries/capabilities.ts reads the rows and calls it.

/** One region's synced instance types: how many there are, and how many the account can launch. */
export interface RegionLaunchCounts {
	readonly region: string;
	readonly total: number;
	readonly launchable: number;
}

/**
 * The catalog regions the account cannot deploy to:
 * - a region the account's own region list does not offer (Azure's subscription `locations`), and
 * - a region where every synced instance type is not launchable — on Azure, each VM size restricted
 *   for this subscription (`NotAvailableForSubscription`) or with zero quota, which is how a sponsored
 *   or restricted subscription shows a region it cannot use.
 *
 * FAILS OPEN: with no synced regions (a fresh connect, a sync error, or no catalog-read permission) the
 * answer is "nothing known to be unavailable", and a region with no synced instance types yet is not
 * marked either. Only evidence marks a region.
 */
export function unavailableRegions(
	catalog: readonly string[],
	synced: readonly string[],
	counts: readonly RegionLaunchCounts[],
): string[] {
	if (synced.length === 0) return [];
	const offered = new Set(synced);
	const out = new Set(catalog.filter((r) => !offered.has(r)));
	for (const c of counts) {
		if (c.total > 0 && c.launchable === 0) out.add(c.region);
	}
	return [...out].sort();
}

/** One region the catalog knows: its code and its geographic group. */
export interface CatalogRegion {
	readonly code: string;
	readonly group: string;
}

/**
 * Up to `limit` regions to suggest when `failed` has no capacity: regions the account can use, other
 * than `failed`, those in the same geographic group first (a nearby region keeps data residency and
 * latency close), each group in catalog order. Empty when the account's usable regions are not known
 * to differ — the caller then says nothing rather than guessing.
 */
export function alternativeRegions(
	failed: string,
	catalog: readonly CatalogRegion[],
	unavailable: readonly string[],
	limit = 3,
): string[] {
	const blocked = new Set([...unavailable, failed]);
	const group = catalog.find((r) => r.code === failed)?.group;
	const usable = catalog.filter((r) => !blocked.has(r.code));
	const near = usable.filter((r) => r.group === group);
	const far = usable.filter((r) => r.group !== group);
	return [...near, ...far].slice(0, limit).map((r) => r.code);
}
