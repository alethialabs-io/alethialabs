// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The entitlements ledger's schema against the feature registry it names.
//
// The database refuses a grant on a protected feature by a CHECK whose list is written out in
// lib/db/schema/entitlement-grant.ts, because a CHECK is a migration. This pins that list to the
// registry's `PROTECTED_FEATURE_KEYS` in both directions: protecting another feature fails here until
// the schema (and so a migration) says so too, and the schema cannot refuse a feature the registry
// does not protect.

import { describe, expect, it } from "vitest";
import { FEATURES, featureKeys, PROTECTED_FEATURE_KEYS } from "@repo/plan-catalog";
import {
	ENTITLEMENT_GRANT_EFFECTS,
	ENTITLEMENT_GRANT_SOURCES,
	ENTITLEMENT_INCIDENT_KINDS,
	LEDGER_REFUSED_FEATURE_KEYS,
} from "@/lib/db/schema/entitlement-grant";

describe("entitlement_grant against the feature registry", () => {
	it("refuses exactly the registry's protected features", () => {
		expect([...LEDGER_REFUSED_FEATURE_KEYS].sort()).toEqual([...PROTECTED_FEATURE_KEYS].sort());
	});

	it("names only registered features", () => {
		const registered = new Set<string>(featureKeys());
		for (const key of LEDGER_REFUSED_FEATURE_KEYS) {
			expect(registered.has(key)).toBe(true);
			expect(FEATURES[key].protected).toBe(true);
		}
	});

	it("has no `plan` source: a whole plan is the billing row, never a grant", () => {
		expect([...ENTITLEMENT_GRANT_SOURCES]).toEqual(["staff", "contract", "experiment"]);
	});

	it("has the three effects and the two incident kinds the design names", () => {
		expect([...ENTITLEMENT_GRANT_EFFECTS]).toEqual(["enable", "disable", "raise_limit"]);
		expect([...ENTITLEMENT_INCIDENT_KINDS]).toEqual(["abuse", "security"]);
	});
});
