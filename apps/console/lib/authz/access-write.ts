// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How a write to an organization's access model changes who can reach what, and so which gates it
// passes. ONE rule, called by every surface that writes grants or custom roles — the console actions
// (app/server/actions/grants.ts, the custom-role path in lib/authz/custom-role-authoring.ts that
// app/server/actions/roles.ts calls) and the CLI routes (app/api/cli/grants/**, app/api/cli/roles/**
// through the same authoring path) — so no surface keeps its own copy of it.
//
// Evaluation is "deny wins" (lib/authz/evaluate.ts), so a write has three possible directions:
//
//   widen    someone may reach something afterwards that no grant gave them before: a new allow
//            grant (also how a custom role is assigned), a new custom role, a rewrite of one that adds
//            a permission or changes its name or description. Those are the paid capability: they
//            need the `customRoles` feature, and the surfaces apply the privilege ceiling to them.
//   restore  a write that removes or shrinks a DENY, which gives back what the deny excluded:
//            revoking a deny grant, and deleting or removing permissions from a custom role that deny
//            grants use. What comes back is bounded by the allow grants the org already holds, so it
//            does not need the feature — an organization must be able to undo its own denies after a
//            downgrade — but it passes the privilege ceiling on exactly the permissions it gives back.
//   narrow   a write that can only take reach away: revoking an allow grant (also how a custom role is
//            unassigned), adding a deny grant, removing permissions from or deleting a custom role no
//            deny grant uses. It needs neither the feature nor a ceiling on what it removes.
//
// The feature is the ONLY gate decided here. The `member:manage_members` permission, the org binding
// of every reference, the privilege ceilings and the target rules (lib/authz/access-guards.ts) are each
// surface's own checks and run whatever the answer here is.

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
	/** `effect` is the STORED grant's: revoking a deny gives back what it excluded. */
	| { kind: "grant.revoke"; effect: "allow" | "deny" }
	| { kind: "role.create" }
	/** `deniedBy` counts the deny grants that use the role: each loses what the rewrite removes. */
	| { kind: "role.update"; stored: CustomRoleContent; next: CustomRoleContent; deniedBy: number }
	/** `deniedBy` counts the deny grants that use the role: they go with it (FK cascade). */
	| { kind: "role.delete"; stored: CustomRoleContent; deniedBy: number };

/** Whether a write can give someone more access (`widen`), give back what a deny excluded (`restore`), or only take access away (`narrow`). */
export type AccessWriteDirection = "widen" | "restore" | "narrow";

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

/** The permissions a rewrite takes out of the role: held today, absent from what it asks for. */
function removedKeys(stored: CustomRoleContent, next: CustomRoleContent): string[] {
	const kept = new Set(next.permissionKeys);
	return stored.permissionKeys.filter((key) => !kept.has(key));
}

/** Classifies `write`. Pure: it reads nothing but its argument. */
export function accessWriteDirection(write: AccessWrite): AccessWriteDirection {
	switch (write.kind) {
		case "grant.create":
			return write.effect === "deny" ? "narrow" : "widen";
		case "grant.revoke":
			return write.effect === "deny" ? "restore" : "narrow";
		case "role.create":
			return "widen";
		case "role.update":
			if (!rewriteOnlyRemoves(write.stored, write.next)) return "widen";
			return write.deniedBy > 0 && removedKeys(write.stored, write.next).length > 0 ? "restore" : "narrow";
		case "role.delete":
			return write.deniedBy > 0 && write.stored.permissionKeys.length > 0 ? "restore" : "narrow";
	}
}

/**
 * The permissions a `restore` role write gives back — the keys the role's deny grants stop
 * excluding — and nothing for any other write. A deny grant's revoke is not listed here: what it gives
 * back is its own role or permission, which the caller expands (`actorCanGrant`).
 */
export function accessWriteRestoredKeys(write: AccessWrite): string[] {
	if (accessWriteDirection(write) !== "restore") return [];
	if (write.kind === "role.update") return removedKeys(write.stored, write.next);
	if (write.kind === "role.delete") return [...write.stored.permissionKeys];
	return [];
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
