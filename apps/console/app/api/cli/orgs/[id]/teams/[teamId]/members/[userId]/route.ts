// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { accessGuardHttp, teamRosterRefusal } from "@/lib/authz/access-guards";
import { authorizeCli, authorizeCliOrg } from "@/lib/authz/guard";
import { removeTeamMembership } from "@/lib/authz/team-membership";
import { cliJson } from "@/lib/cli/respond";
import { cliOkResponse } from "@/lib/validations/cli-contract";
import { rosterRefusalResponse } from "../../../team-access";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * Takes user `userId` off team `teamId`, through the write path the console's manage-team dialog
 * uses (`removeTeamMembership`): behind this route's PDP check (`member:manage_members`), the
 * caller's membership role must hold the organization plugin's `member:delete` (owners and admins),
 * the team must be the org's (404 otherwise), and the person must be on it (400 otherwise). Taking
 * someone off a team that carries deny grants gives back what those excluded, so it is held to the
 * restore rule (403, `restore_exceeds_privilege`; `teamRosterRefusal`). Their organization
 * membership is untouched.
 */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string; teamId: string; userId: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor, credential } = auth;
	const { id, teamId, userId } = await params;

	const access = await authorizeCliOrg(actor, credential, id, "manage_members", {
		type: "member",
	});
	if ("error" in access) return access.error;
	const refused = await teamRosterRefusal(access.actor, "remove", teamId, userId);
	if (refused !== null) {
		const { status, body } = accessGuardHttp(refused);
		return NextResponse.json(body, { status });
	}

	try {
		const outcome = await removeTeamMembership({
			actorUserId: actor.userId,
			orgId: id,
			teamId,
			userId,
		});
		if (!outcome.ok) return rosterRefusalResponse(outcome.refusal);
		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
