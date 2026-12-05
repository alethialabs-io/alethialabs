// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { typedKeys } from "@/lib/typed-object";
import { and, eq, inArray } from "drizzle-orm";
import { authorizeCli } from "@/lib/authz/guard";
import { authorCustomRole } from "@/lib/authz/custom-role-authoring";
import {
	BUILTIN_ROLE_IDS,
	type BuiltInRole,
	BUILT_IN_ROLE_DESCRIPTIONS,
	BUILT_IN_ROLES,
	PERMISSIONS,
} from "@/lib/authz/registry";
import { getServiceDb } from "@/lib/db";
import { role, rolePermission } from "@/lib/db/schema";
import { authoringRefusalResponse } from "./authoring-refusal";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import {
	cliRoleResponse,
	cliRolesResponse,
} from "@/lib/validations/cli-contract";
import { createRoleBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Every registered permission key — what the `"*"` built-in template expands to. */
const ALL_KEYS = PERMISSIONS.map((p) => p.key);

/** The built-in role templates as CLI wire shapes (`"*"` expands to every key). */
function builtinRoleWires() {
	return typedKeys(BUILTIN_ROLE_IDS).map((name) => {
		const keys = BUILT_IN_ROLES[name];
		return {
			id: BUILTIN_ROLE_IDS[name],
			name,
			description: BUILT_IN_ROLE_DESCRIPTIONS[name],
			is_builtin: true,
			permission_keys: keys === "*" ? ALL_KEYS : keys,
		};
	});
}

/**
 * Lists the active org's roles: the four built-in templates (flagged is_builtin,
 * with their resolved permission keys) followed by the org's custom roles. Scoped by
 * org_id, gated on `view` of `member` (access administration). Mirrors listCustomRoles.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const db = getServiceDb();
		const custom = await db
			.select({ id: role.id, name: role.name, description: role.description })
			.from(role)
			.where(and(eq(role.organization_id, actor.orgId), eq(role.is_builtin, false)));

		const byRole = new Map<string, string[]>();
		if (custom.length > 0) {
			const perms = await db
				.select({ roleId: rolePermission.role_id, key: rolePermission.permission_key })
				.from(rolePermission)
				.where(inArray(rolePermission.role_id, custom.map((r) => r.id)));
			for (const p of perms) {
				const list = byRole.get(p.roleId) ?? [];
				list.push(p.key);
				byRole.set(p.roleId, list);
			}
		}

		const customWires = custom.map((r) => ({
			id: r.id,
			name: r.name,
			description: r.description,
			is_builtin: false,
			permission_keys: byRole.get(r.id) ?? [],
		}));

		return cliJson(cliRolesResponse, {
			roles: [...builtinRoleWires(), ...customWires],
		});
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Creates a custom role with its permission keys, through the same authoring path as the
 * createRole action (lib/authz/custom-role-authoring.ts): the customRoles entitlement, the
 * registry filter and privilege ceiling, the ee/ custom roles port, then the alert and Activity
 * records. Gated on `manage_members` of `member`; refusals are answered by
 * {@link authoringRefusalResponse}. */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const parsed = createRoleBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
	}

	try {
		const created = await authorCustomRole(actor, {
			name: parsed.data.name,
			permissionKeys: parsed.data.permission_keys,
		});
		return cliJson(
			cliRoleResponse,
			{
				role: {
					id: created.id,
					name: created.name,
					description: created.description,
					is_builtin: false,
					permission_keys: created.permissionKeys,
				},
			},
			{ status: 201 },
		);
	} catch (err: unknown) {
		const refused = authoringRefusalResponse(err);
		if (refused) return refused;
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
