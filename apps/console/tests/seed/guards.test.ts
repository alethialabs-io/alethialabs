// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo seed's checks on the database it writes to (lib/seed/guards.ts): it writes only to a database
// known to be local or sandbox, refuses one that serves real people unless the operator overrides with
// both switches, touches a personal scope only when it is demo-marked or empty, and stops, without
// touching anything, when an earlier demo still sits in the owner's personal scope under the same slug.

import { describe, expect, it } from "vitest";
import { personalScopeHoldsDemo, SEED_TARGET_MAX_USERS, seedOrgRefusal, seedTargetHostRefusal, seedTargetRefusal } from "@/lib/seed/guards";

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

describe("the seed's target host", () => {
	it("is known to be a sandbox only on the loopback interface", () => {
		expect(seedTargetHostRefusal("postgres://alethia:x@localhost:5433/env_feat", false)).toBeNull();
		expect(seedTargetHostRefusal("postgres://alethia:x@127.0.0.1:5432/alethia", false)).toBeNull();
		expect(seedTargetHostRefusal("postgres://alethia:x@[::1]:5432/alethia", false)).toBeNull();
	});

	it("is refused anywhere else, naming the override", () => {
		for (const url of ["postgres://alethia:x@postgres:5432/alethia", "postgres://u:x@db.example.com:5432/app", "postgres://u:x@localhost.example.com/app", "not a url"]) {
			expect(seedTargetHostRefusal(url, false)).toMatch(/ALETHIA_ALLOW_DEMO_SEED=1 together with --force/);
		}
	});

	it("is written anyway only on the explicit override", () => {
		expect(seedTargetHostRefusal("postgres://alethia:x@postgres:5432/alethia", true)).toBeNull();
	});
});

describe("the organization the seed writes to", () => {
	const personal = { personal: true, exists: true, demoMarked: false, holdsData: false };

	it("may be a personal scope that is demo-marked, empty, or not created yet", () => {
		expect(seedOrgRefusal({ ...personal, demoMarked: true, holdsData: true }, { reset: true, force: false })).toBeNull();
		expect(seedOrgRefusal(personal, { reset: false, force: false })).toBeNull();
		expect(seedOrgRefusal({ ...personal, exists: false }, { reset: true, force: false })).toBeNull();
	});

	it("is never a personal scope that is not demo-marked and holds data, or one --reset would tear down, even with --force", () => {
		expect(seedOrgRefusal({ ...personal, holdsData: true }, { reset: false, force: true })).toMatch(/personal scope/);
		expect(seedOrgRefusal(personal, { reset: true, force: true })).toMatch(/--reset/);
	});

	it("needs --force for another organization that holds data and is not demo-marked", () => {
		const org = { personal: false, exists: true, demoMarked: false, holdsData: true };
		expect(seedOrgRefusal(org, { reset: false, force: false })).toMatch(/--force/);
		expect(seedOrgRefusal(org, { reset: false, force: true })).toBeNull();
	});
});
