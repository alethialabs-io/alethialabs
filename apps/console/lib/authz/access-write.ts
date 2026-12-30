// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which writes to an organization's access model need the `customRoles` plan feature. ONE rule,
// called by every surface that writes grants or custom roles — the console actions
// (app/server/actions/grants.ts, the custom-role path in lib/authz/custom-role-authoring.ts that
// app/server/actions/roles.ts calls) and the CLI routes (app/api/cli/grants/**, app/api/cli/roles/**
// through the same authoring path) — so no surface keeps its own copy of it.
//
// A write WIDENS access when someone could reach something afterwards that they could not reach
// before: a new allow grant (which is also how a custom role is assigned), a new custom role, or a
// rewrite of one that adds a permission or changes its name or description. Those are the paid
// capability. A write NARROWS access when it can only take reach away: revoking a grant (which is
// also how a custom role is unassigned), adding a deny grant, a rewrite that only removes
// permissions, and deleting a custom role. Those stay available whatever the plan, so an
// organization that no longer has the feature can still take back what it handed out while it did.
//
// The feature is the ONLY gate this decides. The `member:manage_members` permission, the org binding
// of every reference, the privilege ceiling and the active-membership rule are each surface's own
// checks and run whatever the answer here is.

import { ActionRefusal } from "@/lib/actions/result";
import { getEntitlements } from "@/lib/authz/entitlements";
import type { Actor } from "@/lib/authz/types";

/** A custom role's content as the classifier compares it: what is stored, or what a rewrite asks for. */
export interface CustomRoleContent {
	name: string;
	/** In a rewrite, `undefined` means "not given": the description stays as it is. */
	description: string | null | undefined;
	/** Already filtered to the registry's keys; the order does not matter. */
	permissionKeys: readonly string[];
}

/** One write to an organization's access model, described by what it changes. */
export type AccessWrite =
	| { kind: "grant.create"; effect: "allow" | "deny" }
	| { kind: "grant.revoke" }
	| { kind: "role.create" }
	| { kind: "role.update"; stored: CustomRoleContent; next: CustomRoleContent }
	| { kind: "role.delete" };

/** Whether a write can give someone more access (`widen`) or only less (`narrow`). */
export type AccessWriteDirection = "widen" | "narrow";

/** A description as the store keeps it: trimmed, and null when nothing is left. */
function storedDescription(description: string | null | undefined): string | null {
	return description?.trim() || null;
}

/**
 * Whether a custom-role rewrite only takes permissions away: every key it keeps is one the role
 * holds today, and its name and description are unchanged (a description left out is unchanged). A
 * rename is authoring, not narrowing, so it stays with the feature even when the key set shrinks.
 */
function rewriteOnlyRemoves(stored: CustomRoleContent, next: CustomRoleContent): boolean {
	const held = new Set(stored.permissionKeys);
	return (
		next.permissionKeys.every((key) => held.has(key)) &&
		next.name.trim() === stored.name.trim() &&
		(next.description === undefined ||
			storedDescription(next.description) === storedDescription(stored.description))
	);
}

/** Classifies `write` as widening or narrowing access. Pure: it reads nothing but its argument. */
export function accessWriteDirection(write: AccessWrite): AccessWriteDirection {
	switch (write.kind) {
		case "grant.create":
			return write.effect === "deny" ? "narrow" : "widen";
		case "grant.revoke":
			return "narrow";
		case "role.create":
			return "widen";
		case "role.update":
			return rewriteOnlyRemoves(write.stored, write.next) ? "narrow" : "widen";
		case "role.delete":
			return "narrow";
	}
}

/** Whether `write` needs the `customRoles` plan feature: exactly the writes that widen access. */
export function accessWriteNeedsCustomRoles(write: AccessWrite): boolean {
	return accessWriteDirection(write) === "widen";
}

/**
 * Whether `actor`'s organization may NOT make `write` for want of the `customRoles` feature: the
 * write widens access and the organization does not have the feature. The CLI routes answer `true`
 * with a 402.
 */
export function accessWriteLacksFeature(actor: Actor, write: AccessWrite): boolean {
	return accessWriteNeedsCustomRoles(write) && !getEntitlements(actor).customRoles;
}

/**
 * Refuses `write` with the `entitlement` refusal `upsell` when {@link accessWriteLacksFeature}; does
 * nothing otherwise. The actions answer that refusal as their `entitlement` result, and the CLI role
 * routes as a 402, so every surface says the same thing.
 */
export function assertAccessWriteEntitled(actor: Actor, write: AccessWrite, upsell: string): void {
	if (accessWriteLacksFeature(actor, write)) {
		throw new ActionRefusal("entitlement", upsell, "customRoles");
	}
}
