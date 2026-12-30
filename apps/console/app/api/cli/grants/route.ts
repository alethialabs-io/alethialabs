// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, desc, eq } from "drizzle-orm";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { getPdp } from "@/lib/authz";
import { authorizeCli } from "@/lib/authz/guard";
import { accessGuardHttp, grantCreateRefusal } from "@/lib/authz/access-guards";
import { NOT_MEMBERSHIP_GRANT } from "@/lib/authz/membership-grant";
import { accessWriteLacksFeature } from "@/lib/authz/access-write";
import { recordActivity } from "@/lib/authz/activity";
import {
	isPermissionKey,
	type PermissionDef,
	type PermissionKey,
	PERMISSIONS,
} from "@/lib/authz/registry";
import { parseGrantResource } from "@/lib/authz/fga-tuples";
import { GRANT_BINDING_MESSAGE, grantBindingViolation } from "@/lib/authz/grant-binding";
import { applyDenyAccess, type GrantApplyState } from "@/lib/authz/grant-revoke";
import { resourceIdOf } from "@/lib/authz/grant-scope";
import { INACTIVE_PRINCIPAL_MESSAGE, lacksActiveMembership } from "@/lib/authz/grants";
import { rolePermissionKeys } from "@/lib/authz/role-permissions";
import { getTupleSync, type ScopedGrant } from "@/lib/authz/tuple-sync";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants, role } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import {
	cliGrantCreateResponse,
	cliGrantsResponse,
} from "@/lib/validations/cli-contract";
import { log } from "@/lib/observability/log";
import { createGrantBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

const VALID_KEYS: ReadonlySet<string> = new Set(PERMISSIONS.map((p) => p.key));

/** Every permission key → its (resource, action) split, for the privilege-ceiling check. */
const PERMISSION_BY_KEY: ReadonlyMap<PermissionKey, PermissionDef> = new Map(
	PERMISSIONS.map((p): [PermissionKey, PermissionDef] => [p.key, p]),
);

/**
 * Privilege-ceiling check (grill finding F1) — the CLI mirror of assignGrant's `actorCanGrant`. An
 * allow-grant may only delegate a role/permission the actor themselves effectively holds, so an admin
 * (who holds `member:manage_members` but not billing) can't self-grant the OWNER role and escalate.
 * The target is expanded to its permission-key set and each key is checked against the actor's
 * effective permissions via the PDP at org scope (no side-effects). Empty set ⇒ allowed.
 */
async function callerCanGrant(
	actor: Actor,
	roleId: string | null,
	permissionKey: string | null,
): Promise<boolean> {
	const keys = roleId
		? await rolePermissionKeys(roleId)
		: permissionKey
			? [permissionKey]
			: [];
	const pdp = getPdp();
	for (const key of keys) {
		if (!isPermissionKey(key)) continue;
		const def = PERMISSION_BY_KEY.get(key);
		if (!def) continue;
		const decision = await pdp.can(actor, def.action, { type: def.resource });
		if (!decision.allowed) return false;
	}
	return true;
}

/** Shape of a grant on the CLI wire (the grant row + its bound role's name). */
function toGrantWire(
	row: typeof grants.$inferSelect,
	roleName: string | null,
) {
	return {
		id: row.id,
		principal_type: row.principal_type,
		principal_id: row.principal_id,
		effect: row.effect,
		role: roleName,
		permission_key: row.permission_key,
		resource_type: row.resource_type,
		resource_id: row.resource_id,
	};
}

/** Lists the active org's access grants, joined to their bound role's name, newest
 * first. Scoped by org_id, gated on `view` of `member` (access administration). A member's role grant
 * is not listed: the Members flows change roles, and this API never revokes one
 * (lib/authz/access-guards.ts). */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const rows = await getServiceDb()
			.select({
				id: grants.id,
				principal_type: grants.principal_type,
				principal_id: grants.principal_id,
				effect: grants.effect,
				role_name: role.name,
				permission_key: grants.permission_key,
				resource_type: grants.resource_type,
				resource_id: grants.resource_id,
			})
			.from(grants)
			.leftJoin(role, eq(grants.role_id, role.id))
			.where(and(eq(grants.org_id, actor.orgId), NOT_MEMBERSHIP_GRANT))
			.orderBy(desc(grants.created_at));

		const grantWires = rows.map((r) => ({
			id: r.id,
			principal_type: r.principal_type,
			principal_id: r.principal_id,
			effect: r.effect,
			role: r.role_name ?? null,
			permission_key: r.permission_key ?? null,
			resource_type: r.resource_type,
			resource_id: r.resource_id ?? null,
		}));

		return cliJson(cliGrantsResponse, { grants: grantWires });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Assigns an access grant (mirrors the assignGrant action) and syncs its PDP
 * tuples. Gated on `manage_members` of `member`; an ALLOW grant also needs the `customRoles` plan
 * feature (402 without it), a deny grant does not but is held to the target rules
 * (lib/authz/access-guards.ts: 403 above the caller's permissions or against an owner by a
 * non-owner, 409 when it would leave nobody able to manage members). An allow grant to a user whose member row
 * in the org is not active is refused, and so is a role, team principal or scoped resource that is
 * not this org's (400, with the `GrantBindingReason` as `reason`). */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const parsed = createGrantBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
	}
	const input = parsed.data;

	// An allow grant widens access and needs the `customRoles` feature; a deny grant only narrows it
	// and does not (lib/authz/access-write.ts, the rule the assignGrant action applies too).
	if (accessWriteLacksFeature(actor, { kind: "grant.create", effect: input.effect })) {
		return NextResponse.json(
			{ error: "Access management requires an Enterprise license." },
			{ status: 402 },
		);
	}

	const hasRole = Boolean(input.role_id);
	const hasPerm = Boolean(input.permission_key);
	if (hasRole === hasPerm) {
		return NextResponse.json(
			{ error: "Provide exactly one of a role or a single permission." },
			{ status: 400 },
		);
	}
	if (input.permission_key && !VALID_KEYS.has(input.permission_key)) {
		return NextResponse.json({ error: "Unknown permission." }, { status: 400 });
	}
	// The org kind with an id and an unrecognised kind (#4734) are refused here, and what comes
	// back is the typed scope the insert and the tuple sync are built from. The kind is checked
	// before a missing id is read as org-wide, so `("projects", no id)` — an admin who meant a
	// project scope — is refused rather than laundered into an org-wide grant.
	const scopeParse = parseGrantResource(input.resource_type, input.resource_id ?? null);
	if (!scopeParse.ok) {
		return NextResponse.json({ error: scopeParse.error }, { status: 400 });
	}
	const scope = scopeParse.resource;
	// The role, a team principal and the scoped resource must all be this org's (a built-in role is
	// valid everywhere) — the same predicate, and the same order, as `assignGrant`; the
	// `grants_org_binding` trigger backs it for every other writer (lib/authz/grant-binding.ts).
	const unbound = await grantBindingViolation({
		orgId: actor.orgId,
		principalType: input.principal_type,
		principalId: input.principal_id,
		roleId: input.role_id ?? null,
		resource: scope,
	});
	if (unbound !== null) {
		return NextResponse.json(
			{ error: GRANT_BINDING_MESSAGE[unbound], reason: unbound },
			{ status: 400 },
		);
	}
	// A deny is held to the target rules (lib/authz/access-guards.ts), the same as assignGrant's.
	const denyRefused = await grantCreateRefusal(actor, {
		principalType: input.principal_type,
		principalId: input.principal_id,
		effect: input.effect,
		roleId: input.role_id ?? null,
		permissionKey: input.permission_key ?? null,
		resourceType: scope.resourceType,
		resourceId: resourceIdOf(scope),
	});
	if (denyRefused !== null) {
		const { status, body } = accessGuardHttp(denyRefused);
		return NextResponse.json(body, { status });
	}
	// Privilege ceiling: an allow-grant may not exceed the caller's own effective permissions.
	if (
		input.effect === "allow" &&
		!(await callerCanGrant(actor, input.role_id ?? null, input.permission_key ?? null))
	) {
		return NextResponse.json(
			{ error: "A grant may not exceed your own permissions." },
			{ status: 403 },
		);
	}

	// A user who is not an active member of the org (suspended, removed, or never a member) gets no
	// allow grant (#5472), the same rule `assignGrant` applies.
	if (
		input.effect === "allow" &&
		input.principal_type === "user" &&
		(await lacksActiveMembership(actor.orgId, input.principal_id))
	) {
		return NextResponse.json({ error: INACTIVE_PRINCIPAL_MESSAGE }, { status: 400 });
	}

	const resourceId = resourceIdOf(scope);
	const resourceType = scope.resourceType;

	try {
		const db = getServiceDb();
		const [created] = await db
			.insert(grants)
			.values({
				org_id: actor.orgId,
				principal_type: input.principal_type,
				principal_id: input.principal_id,
				effect: input.effect,
				role_id: input.role_id ?? null,
				permission_key: input.permission_key ?? null,
				resource_type: resourceType,
				resource_id: resourceId,
			})
			.returning();

		let roleName: string | null = null;
		if (created.role_id) {
			const [r] = await db
				.select({ name: role.name })
				.from(role)
				.where(eq(role.id, created.role_id))
				.limit(1);
			roleName = r?.name ?? null;
		}

		const scoped: ScopedGrant = {
			orgId: actor.orgId,
			principalType: input.principal_type,
			principalId: input.principal_id,
			effect: input.effect,
			...scope,
			roleId: input.role_id ?? null,
			permissionKey: input.permission_key ?? null,
		};
		// A deny is awaited and answers `propagating` until it is enforced (lib/authz/grant-revoke.ts),
		// the same as assignGrant; an allow that fails to sync fails closed and stays best-effort.
		let state: GrantApplyState = "applied";
		if (input.effect === "deny") {
			state = await applyDenyAccess(actor.orgId, scoped);
		} else {
			void getTupleSync()
				.syncScopedGrant(scoped)
				.catch((err: unknown) => log.error("[authz] grant tuple sync failed", { err }));
		}

		emitAlertEventSafe(actor.orgId, "authz.grant.assign", {
			title: `Grant assigned: ${input.effect} ${input.permission_key ?? "role"} on ${resourceType}`,
			severity: "warning",
			actor_id: actor.userId,
			action: "assign",
			resource_type: resourceType,
			resource_id: resourceId ?? undefined,
		});
		recordActivity(actor, "assign", { type: "grant", id: created.id });

		return cliJson(
			cliGrantCreateResponse,
			{ grant: toGrantWire(created, roleName), state },
			{ status: 201 },
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
