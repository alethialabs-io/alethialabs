// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { authorizeCli } from "@/lib/authz/guard";
import { accessWriteLacksFeature } from "@/lib/authz/access-write";
import { recordActivity } from "@/lib/authz/activity";
import { grantScopeFromRow } from "@/lib/authz/fga-tuples";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import { getServiceDb } from "@/lib/db";
import { grants } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliOkResponse } from "@/lib/validations/cli-contract";
import { log } from "@/lib/observability/log";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Revokes an access grant (mirrors the revokeGrant action) and removes its PDP
 * tuples. Gated on `manage_members` of `member`. A revoke only narrows access, so it does not need
 * the `customRoles` plan feature (lib/authz/access-write.ts, the rule the action applies too): an
 * org that no longer has the feature can still remove the grants it made while it did. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	if (accessWriteLacksFeature(actor, { kind: "grant.revoke" })) {
		return NextResponse.json(
			{ error: "Access management requires an Enterprise license." },
			{ status: 402 },
		);
	}

	try {
		const db = getServiceDb();
		const [g] = await db
			.select()
			.from(grants)
			.where(and(eq(grants.id, id), eq(grants.org_id, actor.orgId)))
			.limit(1);
		if (!g) return cliJson(cliOkResponse, { ok: true });

		await db
			.delete(grants)
			.where(and(eq(grants.id, id), eq(grants.org_id, actor.orgId)));

		// The row is raw columns, so it is narrowed rather than spread into a `ScopedGrant`. A null
		// scope is an ALLOW row that confers nothing (the #4584 ruling, via `targetForEffect`); it
		// has no object to clear, which is what ee's writer already did for it (a no-op).
		const scope = grantScopeFromRow({
			orgId: g.org_id,
			principalType: g.principal_type === "team" ? "team" : "user",
			principalId: g.principal_id,
			effect: g.effect === "deny" ? "deny" : "allow",
			resourceType: g.resource_type,
			resourceId: g.resource_id,
		});
		if (scope !== null) {
			void getTupleSync()
				.removeScopedGrant({ ...scope, roleId: g.role_id, permissionKey: g.permission_key })
				.catch((err: unknown) => log.error("[authz] grant tuple removal failed", { err }));
		}

		emitAlertEventSafe(actor.orgId, "authz.grant.revoke", {
			title: `Grant revoked: ${g.effect} ${g.permission_key ?? "role"} on ${g.resource_type}`,
			severity: "warning",
			actor_id: actor.userId,
			action: "revoke",
			resource_type: g.resource_type,
			resource_id: g.resource_id ?? undefined,
		});
		recordActivity(actor, "revoke", { type: "grant", id });

		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
