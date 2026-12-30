// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tuple-repair worker's pure parts: the wait between attempts, and the grant a repair row stands
// for. The queue's SQL, its triggers and the drain run against real Postgres in
// tests/integration/tuple-repair-queue.test.ts.

import { describe, expect, it } from "vitest";
import { repairBackoffSeconds, scopedGrantOfRepair, type TupleRepairRow } from "@/lib/authz/tuple-repair";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const ROLE = "44444444-4444-4444-8444-444444444444";

/** A repair row; `over` changes what it stands for. */
function repair(over: Partial<TupleRepairRow> = {}): TupleRepairRow {
	return {
		id: "r-1",
		kind: "remove",
		org_id: ORG,
		principal_type: "user",
		principal_id: USER,
		effect: "allow",
		role_id: null,
		permission_key: "project:deploy",
		permission_keys: ["project:deploy"],
		resource_type: "org",
		resource_id: null,
		parent_type: null,
		parent_id: null,
		attempts: 1,
		...over,
	};
}

describe("repairBackoffSeconds", () => {
	it("waits a minute after the first attempt, doubles, and stops at an hour", () => {
		expect(repairBackoffSeconds(0)).toBe(60);
		expect(repairBackoffSeconds(1)).toBe(60);
		expect(repairBackoffSeconds(2)).toBe(120);
		expect(repairBackoffSeconds(3)).toBe(240);
		expect(repairBackoffSeconds(7)).toBe(3600);
		expect(repairBackoffSeconds(1000)).toBe(3600);
	});
});

describe("scopedGrantOfRepair", () => {
	it("an org-wide row is the org-wide grant, with the keys it takes away", () => {
		expect(scopedGrantOfRepair(repair())).toEqual({
			orgId: ORG,
			principalType: "user",
			principalId: USER,
			effect: "allow",
			resourceType: "org",
			roleId: null,
			permissionKey: "project:deploy",
			permissionKeys: ["project:deploy"],
		});
	});

	it("a role row trimmed of keys carries the role and only the removed keys", () => {
		const grant = scopedGrantOfRepair(
			repair({ role_id: ROLE, permission_key: null, permission_keys: ["project:view"], resource_type: "project", resource_id: PROJECT, principal_type: "team", effect: "deny" }),
		);
		expect(grant).toMatchObject({
			principalType: "team",
			effect: "deny",
			resourceType: "project",
			resourceId: PROJECT,
			roleId: ROLE,
			permissionKey: null,
			permissionKeys: ["project:view"],
		});
	});

	it("an allow row that scopes to nothing (the org kind with a resource id) stands for no grant", () => {
		expect(scopedGrantOfRepair(repair({ resource_type: "org", resource_id: PROJECT }))).toBeNull();
	});
});
describe("scopedGrantOfRepair on rows that are not grants", () => {
	it("a team_member or edge row, or a grant row missing its org, stands for no grant", () => {
		expect(scopedGrantOfRepair(repair({ kind: "team_member", org_id: null, effect: null, resource_type: "team", resource_id: PROJECT }))).toBeNull();
		expect(scopedGrantOfRepair(repair({ org_id: null }))).toBeNull();
	});
});
