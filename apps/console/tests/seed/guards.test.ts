// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo seed's checks on the database it writes to (lib/seed/guards.ts): it refuses a database that
// serves real people unless the operator overrides with both switches, and it stops, without touching
// anything, when an earlier demo still sits in the owner's personal scope under the same slug.

import { describe, expect, it } from "vitest";
import { personalScopeHoldsDemo, SEED_TARGET_MAX_USERS, seedTargetRefusal } from "@/lib/seed/guards";

describe("the seed's target database", () => {
	it("may be written when it looks like a sandbox", () => {
		expect(seedTargetRefusal({ users: 6, billedOrganizations: 0 }, false)).toBeNull();
	});

	it("is refused when any organization is billed through a payment provider", () => {
		expect(seedTargetRefusal({ users: 6, billedOrganizations: 1 }, false)).toMatch(/billed through a payment provider/);
	});

	it("is refused when it holds more accounts than a sandbox does", () => {
		expect(seedTargetRefusal({ users: SEED_TARGET_MAX_USERS + 1, billedOrganizations: 0 }, false)).toMatch(/accounts/);
	});

	it("is written anyway only on the explicit override", () => {
		expect(seedTargetRefusal({ users: 5000, billedOrganizations: 40 }, true)).toBeNull();
	});
});

describe("an earlier demo in the owner's personal scope", () => {
	const marked = JSON.stringify({ demo: true, seeder: "seed-demo" });

	it("is found when the personal organization carries the seed's marker under this slug", () => {
		expect(personalScopeHoldsDemo({ slug: "demo-acme", metadata: marked }, "demo-acme")).toBe(true);
	});

	it("is not found under another slug, without the marker, or with unreadable metadata", () => {
		expect(personalScopeHoldsDemo({ slug: "demo-acme", metadata: marked }, "demo-globex")).toBe(false);
		expect(personalScopeHoldsDemo({ slug: "demo-acme", metadata: JSON.stringify({ demo: true }) }, "demo-acme")).toBe(false);
		expect(personalScopeHoldsDemo({ slug: "demo-acme", metadata: "{" }, "demo-acme")).toBe(false);
		expect(personalScopeHoldsDemo(undefined, "demo-acme")).toBe(false);
	});
});
