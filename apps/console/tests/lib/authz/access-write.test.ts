// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The one rule for which access writes need the `customRoles` feature (lib/authz/access-write.ts):
// a write that WIDENS access needs it, a write that only NARROWS access does not. Every row of the
// table is written out by hand; none is derived from the function under test.

import { describe, expect, it } from "vitest";
import { ActionRefusal } from "@/lib/actions/result";
import {
	type AccessWrite,
	type AccessWriteDirection,
	accessWriteDirection,
	accessWriteLacksFeature,
	accessWriteNeedsCustomRoles,
	assertAccessWriteEntitled,
	type CustomRoleContent,
} from "@/lib/authz/access-write";
import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

/** A custom role as stored: two permissions, a name and a description. */
const STORED: CustomRoleContent = {
	name: "Deployers",
	description: "Ship to prod",
	permissionKeys: ["project:view", "project:deploy"],
};

/** A rewrite of {@link STORED} into `next`. */
function rewrite(next: Partial<CustomRoleContent>): AccessWrite {
	return { kind: "role.update", stored: STORED, next: { ...STORED, ...next } };
}

const TABLE: readonly [string, AccessWrite, AccessWriteDirection][] = [
	["an allow grant (also how a custom role is assigned)", { kind: "grant.create", effect: "allow" }, "widen"],
	["a deny grant", { kind: "grant.create", effect: "deny" }, "narrow"],
	["revoking a grant (also how a custom role is unassigned)", { kind: "grant.revoke" }, "narrow"],
	["creating a custom role", { kind: "role.create" }, "widen"],
	["deleting a custom role", { kind: "role.delete" }, "narrow"],
	["a rewrite that removes one permission", rewrite({ permissionKeys: ["project:view"] }), "narrow"],
	["a rewrite that removes every permission", rewrite({ permissionKeys: [] }), "narrow"],
	["a rewrite that changes nothing", rewrite({}), "narrow"],
	["a rewrite that keeps the keys in another order", rewrite({ permissionKeys: ["project:deploy", "project:view"] }), "narrow"],
	["a rewrite that adds a permission", rewrite({ permissionKeys: ["project:view", "project:deploy", "project:destroy"] }), "widen"],
	["a rewrite that swaps one permission for another", rewrite({ permissionKeys: ["project:view", "project:destroy"] }), "widen"],
	["a rewrite that renames the role, even while removing a key", rewrite({ name: "Shippers", permissionKeys: ["project:view"] }), "widen"],
	["a rewrite that changes the description", rewrite({ description: "Ship anywhere" }), "widen"],
	["a rewrite that clears the description", rewrite({ description: "" }), "widen"],
	["a rewrite that leaves the description out (the CLI's)", rewrite({ description: undefined, permissionKeys: [] }), "narrow"],
	["a rewrite whose name differs only by surrounding space", rewrite({ name: "  Deployers " }), "narrow"],
	["a rewrite whose description differs only by surrounding space", rewrite({ description: " Ship to prod  " }), "narrow"],
];

describe("accessWriteDirection", () => {
	it.each(TABLE)("%s → %s", (_name, write, expected) => {
		expect(accessWriteDirection(write)).toBe(expected);
		expect(accessWriteNeedsCustomRoles(write)).toBe(expected === "widen");
	});

	it("reads an empty stored description and an absent one as the same", () => {
		const stored: CustomRoleContent = { name: "Ops", description: null, permissionKeys: ["runner:view"] };
		expect(
			accessWriteDirection({ kind: "role.update", stored, next: { name: "Ops", description: "", permissionKeys: [] } }),
		).toBe("narrow");
		expect(
			accessWriteDirection({ kind: "role.update", stored, next: { name: "Ops", description: undefined, permissionKeys: [] } }),
		).toBe("narrow");
	});
});

describe("assertAccessWriteEntitled", () => {
	/** An actor whose org has the `customRoles` feature when `on`, and the community baseline otherwise. */
	function actor(on: boolean): Actor {
		return {
			credential: "session",
			userId: "u-1",
			orgId: "o-1",
			entitlements: { ...COMMUNITY_ENTITLEMENTS, customRoles: on },
		};
	}

	it.each(TABLE)("%s: refused without the feature exactly when it widens", (_name, write, expected) => {
		expect(accessWriteLacksFeature(actor(false), write)).toBe(expected === "widen");
		expect(accessWriteLacksFeature(actor(true), write)).toBe(false);
		if (expected === "widen") {
			expect(() => assertAccessWriteEntitled(actor(false), write, "Upgrade.")).toThrow(ActionRefusal);
		} else {
			expect(() => assertAccessWriteEntitled(actor(false), write, "Upgrade.")).not.toThrow();
		}
		expect(() => assertAccessWriteEntitled(actor(true), write, "Upgrade.")).not.toThrow();
	});

	it("refuses with the entitlement kind, the caller's sentence and the customRoles feature", () => {
		try {
			assertAccessWriteEntitled(actor(false), { kind: "role.create" }, "Custom roles require an Enterprise license.");
			expect.unreachable("an unentitled role.create was not refused");
		} catch (err) {
			expect(err).toBeInstanceOf(ActionRefusal);
			expect(err).toMatchObject({
				kind: "entitlement",
				message: "Custom roles require an Enterprise license.",
				feature: "customRoles",
			});
		}
	});
});
