"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WRITES, plus one orphaned read (ADR 0005 D1/D4, #6129). The Access page's reads — the grants page
// and the builder's options — moved to `lib/rpc/procedures/members.ts` and are served over GET.
// `assignGrant` and `revokeGrant` are `defineAction`s returning `ActionResult<T>`. The request's
// SHAPE is now checked first (zod, a `validation` result); after it, every check they made as plain
// actions (the PDP gate, the entitlement, the org binding, the privilege ceiling, the
// active-membership refusal) runs in the same order as before.

import { z } from "zod";
import { and, desc, eq } from "drizzle-orm";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { accessGuardRefusal, grantCreateRefusal } from "@/lib/authz/access-guards";
import { NOT_MEMBERSHIP_GRANT } from "@/lib/authz/membership-grant";
import { type AccessWrite, assertAccessWriteEntitled } from "@/lib/authz/access-write";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { actorCanGrant } from "@/lib/authz/ceiling";
import { grantBindingViolation } from "@/lib/authz/grant-binding";
import { parseGrantResource } from "@/lib/authz/fga-tuples";
import {
	applyDenyAccess,
	type GrantApplyState,
	type RevokeState,
	revokeOrgGrant,
} from "@/lib/authz/grant-revoke";
import { INACTIVE_PRINCIPAL_MESSAGE, lacksActiveMembership } from "@/lib/authz/grants";
import { resourceIdOf } from "@/lib/authz/grant-scope";
import { authorize } from "@/lib/authz/guard";
import { PERMISSIONS } from "@/lib/authz/registry";
import { getTupleSync, type ScopedGrant } from "@/lib/authz/tuple-sync";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants, role, user } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { sentence } from "@/i18n/sentences";

const VALID_KEYS: ReadonlySet<string> = new Set(PERMISSIONS.map((p) => p.key));

/**
 * Gate for adding access grants. Enforces `member:manage_members` via the PDP FIRST (a
 * viewer/operator without it is denied and the denial is recorded), THEN the `customRoles` plan
 * feature for a write that WIDENS access — an allow grant. A deny grant does not need the feature
 * (lib/authz/access-write.ts, the one rule the CLI grant routes apply too); the target rules of
 * lib/authz/access-guards.ts hold it instead. Returns the resolved actor.
 */
async function requireAccessAdmin(write: AccessWrite) {
	const actor = await authorize("manage_members", { type: "member" });
	assertAccessWriteEntitled(actor, write, sentence("accessNeedsEnterprise"));
	return actor;
}

export interface GrantOption {
	id: string;
	label: string;
}
export interface GrantOptions {
	principals: { id: string; label: string; type: "user" | "team" }[];
	roles: { id: string; name: string; builtin: boolean }[];
	permissions: { key: string; resource: string; action: string }[];
	resources: Record<"project" | "runner" | "cloud_identity", GrantOption[]>;
}

export interface AssignGrantInput {
	principalType: "user" | "team";
	principalId: string;
	effect: "allow" | "deny";
	roleId?: string | null;
	permissionKey?: string | null;
	/**
	 * The kind half of the scope. Typed `string` and not `GrantResourceType` DELIBERATELY: a
	 * server action's arguments arrive over the wire from a client bundle, so a union here would
	 * be a claim the compiler cannot keep. `assignGrant` parses it with `parseGrantResource`
	 * instead, which is the only place the check can be true — and the only way to obtain the
	 * `GrantResource` that the insert and `syncScopedGrant` are built from.
	 */
	resourceType: string;
	resourceId?: string | null;
}

/**
 * The runtime shape of {@link AssignGrantInput}. A server action's argument arrives over the wire,
 * so the TypeScript type is a claim, not a check: before this, a request that OMITTED `effect`
 * skipped both the privilege ceiling and the active-member check (each tests `effect === "allow"`)
 * while the insert fell back to the column default, `allow` (#5478 review). `effect` and
 * `principalType` are required enums here, so an omitted or unknown value is refused.
 */
const assignGrantInputSchema = z.object({
	principalType: z.enum(["user", "team"]),
	principalId: z.string().min(1),
	effect: z.enum(["allow", "deny"]),
	roleId: z.string().nullish(),
	permissionKey: z.string().nullish(),
	resourceType: z.string(),
	resourceId: z.string().nullish(),
});

/**
 * Writes one access grant, after refusing every request it cannot store faithfully: a malformed
 * request (no `effect`, an unknown `principalType`, …; a `validation` result, decided from the
 * request alone before the PDP is asked), then — in this order, inside `writeGrant` — a caller
 * without `member:manage_members`, an ALLOW grant in an org without the `customRoles` feature (a
 * deny grant needs no feature), a role-and-permission pair (or neither), an unknown permission key,
 * the org kind carrying a resource id, an unrecognised resource kind, a role, team principal or scoped
 * resource that is not this org's (a `ForbiddenError` whose reason is the `GrantBindingReason`), a
 * deny the target rules refuse (a deny above the grantor's own permissions, an owner denied by a
 * non-owner, a deny that would leave nobody able to manage members — lib/authz/access-guards.ts, a
 * `conflict` with its sentence and code), an allow-grant that exceeds the grantor's own permissions,
 * and an allow-grant to a user without an ACTIVE member row in the org — suspended, removed, or never
 * a member (#5472). Then syncs the grant's PDP tuples — awaited for a deny, whose `state` is
 * `propagating` while they are still being written — and records the security event.
 */
export async function assignGrant(
	raw: z.input<typeof assignGrantInputSchema>,
): Promise<ActionResult<{ assigned: true; state: GrantApplyState }>> {
	return defineAction({
		input: assignGrantInputSchema,
		run: async ({ input }) => {
			const state = await writeGrant(input);
			return { assigned: true as const, state };
		},
	})(raw);
}

/**
 * The body of {@link assignGrant}, on input whose SHAPE is already checked. Answers `propagating`
 * while a new deny's tuples are still being written.
 */
async function writeGrant(input: AssignGrantInput): Promise<GrantApplyState> {
	const actor = await requireAccessAdmin({ kind: "grant.create", effect: input.effect });
	const hasRole = Boolean(input.roleId);
	const hasPerm = Boolean(input.permissionKey);
	if (hasRole === hasPerm) {
		throw new ActionRefusal("conflict", sentence("grantRoleOrPermission"));
	}
	if (input.permissionKey && !VALID_KEYS.has(input.permissionKey)) {
		throw new ActionRefusal("conflict", sentence("unknownPermission"));
	}
	// The org kind with an id, an unrecognised kind (#4734) and an empty id are all refused here,
	// and what comes back is the typed scope everything below is built from — so there is no
	// second derivation of the kind from the id to launder one of those into an org-wide grant.
	const parsed = parseGrantResource(input.resourceType, input.resourceId ?? null);
	if (!parsed.ok) throw new ActionRefusal("conflict", parsed.error);
	const scope = parsed.resource;
	// Everything the grant references belongs to THIS org (or is a built-in role): the role, a team
	// principal, and the scoped resource. Checked before the ceiling, so a role of another org is
	// refused for what it is rather than evaluated. The `grants_org_binding` trigger is the backstop
	// for the same predicate; this is what turns it into a named refusal (lib/authz/grant-binding.ts)
	// — named on the SERVER: the `ForbiddenError` carries the reason, and the client is told only
	// `forbidden` (defineAction), never which reference was foreign.
	const unbound = await grantBindingViolation({
		orgId: actor.orgId,
		principalType: input.principalType,
		principalId: input.principalId,
		roleId: input.roleId ?? null,
		resource: scope,
	});
	if (unbound !== null) {
		throw new ForbiddenError("manage_members", { type: "member" }, unbound);
	}
	// A deny is held to the target rules: within the grantor's own permissions, never against an
	// owner unless the grantor is one, never leaving the org without a member manager.
	const denyRefused = await grantCreateRefusal(actor, {
		principalType: input.principalType,
		principalId: input.principalId,
		effect: input.effect,
		roleId: input.roleId ?? null,
		permissionKey: input.permissionKey ?? null,
		resourceType: scope.resourceType,
		resourceId: resourceIdOf(scope),
	});
	if (denyRefused !== null) throw accessGuardRefusal(denyRefused);
	// Privilege ceiling: an allow-grant may not exceed the grantor's own effective permissions.
	if (
		input.effect === "allow" &&
		!(await actorCanGrant(actor, input.roleId ?? null, input.permissionKey ?? null))
	) {
		throw new ForbiddenError(
			"manage_members",
			{ type: "member" },
			"exceeds_grantor_privilege",
		);
	}
	// A user who is not an active member of the org (suspended, removed, or never a member) gets no
	// allow grant: the member lifecycle refuses it in `ensureMemberGrant`, and this API must not be
	// the way around that. A grant planted for a non-member would become live if they later joined.
	if (
		input.effect === "allow" &&
		input.principalType === "user" &&
		(await lacksActiveMembership(actor.orgId, input.principalId))
	) {
		throw new ActionRefusal("conflict", INACTIVE_PRINCIPAL_MESSAGE);
	}
	const resourceId = resourceIdOf(scope);
	const resourceType = scope.resourceType;

	await getServiceDb()
		.insert(grants)
		.values({
			org_id: actor.orgId,
			principal_type: input.principalType,
			principal_id: input.principalId,
			effect: input.effect,
			role_id: input.roleId ?? null,
			permission_key: input.permissionKey ?? null,
			resource_type: resourceType,
			resource_id: resourceId,
		});

	const scoped: ScopedGrant = {
		orgId: actor.orgId,
		principalType: input.principalType,
		principalId: input.principalId,
		effect: input.effect,
		...scope,
		roleId: input.roleId ?? null,
		permissionKey: input.permissionKey ?? null,
	};
	// A deny is awaited: one stored but not enforced is shown as added while it excludes nothing
	// (lib/authz/grant-revoke.ts). An allow that fails to sync fails closed, so it stays best-effort.
	let state: GrantApplyState = "applied";
	if (input.effect === "deny") {
		state = await applyDenyAccess(actor.orgId, scoped);
	} else {
		void getTupleSync()
			.syncScopedGrant(scoped)
			.catch((err: unknown) => log.error("[authz] grant tuple sync failed", { err }));
	}

	// Security event: an access grant was assigned (gated to advancedAlerting in emit).
	emitAlertEventSafe(actor.orgId, "authz.grant.assign", {
		title: `Grant assigned: ${input.effect} ${input.permissionKey ?? "role"} on ${resourceType}`,
		severity: "warning",
		actor_id: actor.userId,
		action: "assign",
		resource_type: resourceType,
		resource_id: resourceId ?? undefined,
	});
	recordActivity(actor, "assign", { type: "grant" });
	return state;
}

const revokeGrantInput = z.object({ id: z.string().uuid() });

/**
 * Revokes one of the addressed org's grants (lib/authz/grant-revoke.ts, shared with the CLI). Needs
 * `member:manage_members` and NOT the `customRoles` feature, so an org that no longer has the feature
 * can still remove a grant it made while it did. Refused, as a `conflict` with its sentence: a
 * member's role grant (the Members page changes roles), a deny whose removal would give back more
 * than the caller holds, and an owner's grant revoked by a non-owner. A grant of another org, or one
 * already gone, is a no-op. `state` is `propagating` while the access removal is still being retried.
 */
export async function revokeGrant(
	raw: z.input<typeof revokeGrantInput>,
): Promise<ActionResult<{ id: string; state: RevokeState }>> {
	return defineAction({
		input: revokeGrantInput,
		run: async ({ input }) => ({ id: input.id, state: await deleteGrant(input.id) }),
	})(raw);
}

/** The body of {@link revokeGrant}, on validated input. */
async function deleteGrant(id: string): Promise<RevokeState> {
	const actor = await authorize("manage_members", { type: "member" });
	const outcome = await revokeOrgGrant(actor, id);
	switch (outcome.kind) {
		case "absent":
			return "revoked";
		case "lacks-feature":
			throw new ActionRefusal("entitlement", sentence("accessNeedsEnterprise"), "customRoles");
		case "refused":
			throw accessGuardRefusal(outcome.code);
		case "done":
			return outcome.state;
	}
}

export interface AccessGrantRow {
	id: string;
	principalType: string;
	principalId: string;
	principalLabel: string;
	effect: "allow" | "deny";
	roleName: string | null;
	permissionKey: string | null;
	resourceType: string;
	resourceId: string | null;
	createdAt: string;
}

/**
 * Every grant in the active org, enriched for the Access table. When `projectId` is given the list
 * is scoped to grants bound to that project (`resource_type = "project"` and `resource_id`), for the
 * project-scoped Access surface; without it, every org grant but the members' role grants, which the
 * Members page manages (lib/authz/access-guards.ts).
 */
export async function listAccessGrants(projectId?: string): Promise<AccessGrantRow[]> {
	// Enumerating grants requires `member:view` (viewers keep parity; non-members are
	// denied) — mirrors the CLI GET /api/cli/grants gate.
	const actor = await authorize("view", { type: "member" });
	const rows = await getServiceDb()
		.select({
			id: grants.id,
			principalType: grants.principal_type,
			principalId: grants.principal_id,
			principalName: user.name,
			principalEmail: user.email,
			effect: grants.effect,
			roleName: role.name,
			permissionKey: grants.permission_key,
			resourceType: grants.resource_type,
			resourceId: grants.resource_id,
			createdAt: grants.created_at,
		})
		.from(grants)
		.leftJoin(user, eq(grants.principal_id, user.id))
		.leftJoin(role, eq(grants.role_id, role.id))
		.where(
			projectId
				? and(
						eq(grants.org_id, actor.orgId),
						eq(grants.resource_type, "project"),
						eq(grants.resource_id, projectId),
					)
				: and(eq(grants.org_id, actor.orgId), NOT_MEMBERSHIP_GRANT),
		)
		.orderBy(desc(grants.created_at));

	return rows.map((r) => ({
		id: r.id,
		principalType: r.principalType,
		principalId: r.principalId,
		principalLabel: r.principalName ?? r.principalEmail ?? `${r.principalId.slice(0, 8)}…`,
		effect: r.effect === "deny" ? "deny" : "allow",
		roleName: r.roleName,
		permissionKey: r.permissionKey,
		resourceType: r.resourceType,
		resourceId: r.resourceId,
		createdAt: r.createdAt.toISOString(),
	}));
}
