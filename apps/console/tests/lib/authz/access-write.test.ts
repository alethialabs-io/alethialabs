// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The one rule for which access writes need the `customRoles` feature (lib/authz/access-write.ts):
// a write that WIDENS access needs it; a write that only NARROWS access does not; a write that gives
// back what a deny grant excluded RESTORES access, needs no feature (an org can always undo its own
// denies) and is held to the actor's ceiling on exactly the keys it gives back. Every row of the table
// is written out by hand; none is derived from the function under test.

import { describe, expect, it } from "vitest";
import { ActionRefusal } from "@/lib/actions/result";
import {
	type AccessWrite,
	type AccessWriteDirection,
	accessWriteDirection,
	accessWriteLacksFeature,
	accessWriteNeedsCustomRoles,
	accessWriteRestoredKeys,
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

/** A rewrite of {@link STORED} into `next`, for a role `deniedBy` deny grants use. */
function rewrite(next: Partial<CustomRoleContent>, deniedBy = 0): AccessWrite {
	return { kind: "role.update", stored: STORED, next: { ...STORED, ...next }, deniedBy };
}

/** Deleting {@link STORED} (or `stored`), a role `deniedBy` deny grants use. */
function remove(deniedBy: number, stored: CustomRoleContent = STORED): AccessWrite {
	return { kind: "role.delete", stored, deniedBy };
}

const TABLE: readonly [string, AccessWrite, AccessWriteDirection][] = [
	["an allow grant (also how a custom role is assigned)", { kind: "grant.create", effect: "allow" }, "widen"],
	["a deny grant", { kind: "grant.create", effect: "deny" }, "narrow"],
	["revoking an allow grant (also how a custom role is unassigned)", { kind: "grant.revoke", effect: "allow" }, "narrow"],
	["revoking a deny grant: what it excluded comes back", { kind: "grant.revoke", effect: "deny" }, "restore"],
	["creating a custom role", { kind: "role.create" }, "widen"],
	["deleting a custom role no deny grant uses", remove(0), "narrow"],
	["deleting a custom role a deny grant uses: its keys come back", remove(1), "restore"],
	["deleting an empty custom role a deny grant uses: nothing comes back", remove(2, { ...STORED, permissionKeys: [] }), "narrow"],
	["a rewrite that removes one permission", rewrite({ permissionKeys: ["project:view"] }), "narrow"],
	["a rewrite that removes every permission", rewrite({ permissionKeys: [] }), "narrow"],
	["a rewrite that removes a permission from a role a deny grant uses", rewrite({ permissionKeys: ["project:view"] }, 1), "restore"],
	["a rewrite that removes every permission from a role deny grants use", rewrite({ permissionKeys: [] }, 3), "restore"],
	["a rewrite that changes nothing", rewrite({}), "narrow"],
	["a rewrite that changes nothing on a role a deny grant uses", rewrite({}, 1), "narrow"],
	["a rewrite that keeps the keys in another order", rewrite({ permissionKeys: ["project:deploy", "project:view"] }), "narrow"],
	["a rewrite that adds a permission", rewrite({ permissionKeys: ["project:view", "project:deploy", "project:destroy"] }), "widen"],
	["a rewrite that adds a permission to a role a deny grant uses", rewrite({ permissionKeys: ["project:view", "project:deploy", "project:destroy"] }, 1), "widen"],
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
			accessWriteDirection({ kind: "role.update", stored, next: { name: "Ops", description: "", permissionKeys: [] }, deniedBy: 0 }),
		).toBe("narrow");
		expect(
			accessWriteDirection({
				kind: "role.update",
				stored,
				next: { name: "Ops", description: undefined, permissionKeys: [] },
				deniedBy: 0,
			}),
		).toBe("narrow");
	});
});

describe("accessWriteRestoredKeys", () => {
	it("names the keys a shrink of a deny-cited role gives back, and only those", () => {
		expect(accessWriteRestoredKeys(rewrite({ permissionKeys: ["project:view"] }, 1))).toEqual(["project:deploy"]);
		expect(accessWriteRestoredKeys(rewrite({ permissionKeys: [] }, 1))).toEqual(["project:view", "project:deploy"]);
	});

	it("names every key of a deleted deny-cited role", () => {
		expect(accessWriteRestoredKeys(remove(1))).toEqual(["project:view", "project:deploy"]);
	});

	it("names nothing for a write that does not restore", () => {
		expect(accessWriteRestoredKeys(remove(0))).toEqual([]);
		expect(accessWriteRestoredKeys(rewrite({ permissionKeys: ["project:view"] }))).toEqual([]);
		expect(accessWriteRestoredKeys({ kind: "grant.create", effect: "deny" })).toEqual([]);
		// A deny grant's revoke restores, but what it gives back is its own role or permission,
		// which the caller expands through actorCanGrant.
		expect(accessWriteRestoredKeys({ kind: "grant.revoke", effect: "deny" })).toEqual([]);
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
