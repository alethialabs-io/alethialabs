// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import { authorizeCli, ensureCliOrgAccess } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { team } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliOkResponse } from "@/lib/validations/cli-contract";
import { teamRoleRefusal } from "../team-access";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * Deletes a team from organization `id` (team_member rows cascade). Beyond the route's PDP check,
 * the caller's membership role must hold `team:delete` (owners and admins), as on the console.
 */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string; teamId: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor, credential } = auth;
	const { id, teamId } = await params;

	const denied = await ensureCliOrgAccess(actor, credential, id, "manage_members", {
		type: "member",
	});
	if (denied) return denied;

	try {
		const roleRefusal = await teamRoleRefusal(actor.userId, id, "delete");
		if (roleRefusal) return roleRefusal;

		const db = getServiceDb();
		const [t] = await db
			.select({ id: team.id })
			.from(team)
			.where(and(eq(team.id, teamId), eq(team.organizationId, id)))
			.limit(1);
		if (!t) {
			return NextResponse.json({ error: "Team not found" }, { status: 404 });
		}

		await db.delete(team).where(eq(team.id, teamId));

		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
