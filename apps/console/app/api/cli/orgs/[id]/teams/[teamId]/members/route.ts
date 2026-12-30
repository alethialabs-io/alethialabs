// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { accessGuardHttp, teamRosterRefusal } from "@/lib/authz/access-guards";
import { authorizeCli, authorizeCliOrg, ensureCliOrgAccess } from "@/lib/authz/guard";
import { addTeamMembership, listTeamMembership, type TeamRosterEntry } from "@/lib/authz/team-membership";
import { cliJson } from "@/lib/cli/respond";
import { cliTeamMemberResponse, cliTeamMembersResponse } from "@/lib/validations/cli-contract";
import { addTeamMemberBody } from "@/lib/validations/cli-request-bodies";
import { rosterRefusalResponse } from "../../team-access";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** One roster entry in the CLI's wire shape. */
function toWire(entry: TeamRosterEntry) {
	return { user_id: entry.userId, email: entry.email, name: entry.name };
}

/** Lists who is on team `teamId` of organization `id`. A team of another org is 404. */
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string; teamId: string }> },
) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor, credential } = auth;
	const { id, teamId } = await params;

	const denied = await ensureCliOrgAccess(actor, credential, id, "view", { type: "member" });
	if (denied) return denied;

	try {
		const roster = await listTeamMembership(id, teamId);
		if (roster === null) {
			return NextResponse.json({ error: "Team not found." }, { status: 404 });
		}
		return cliJson(cliTeamMembersResponse, { members: roster.map(toWire) });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/**
 * Puts one person on team `teamId`, through the write path the console's manage-team dialog uses
 * (`addTeamMembership`): behind this route's PDP check (`member:manage_members`), the caller's
 * membership role must hold the organization plugin's `member:update` (owners and admins), the
 * person must be an active member of the org, and the team must be the org's. 201 when this call
 * added them, 200 when they were already on the team.
 */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string; teamId: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor, credential } = auth;
	const { id, teamId } = await params;

	const access = await authorizeCliOrg(actor, credential, id, "manage_members", {
		type: "member",
	});
	if ("error" in access) return access.error;

	const parsed = addTeamMemberBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
	}
	const refused = await teamRosterRefusal(access.actor, "add", teamId, parsed.data.user_id);
	if (refused !== null) {
		const { status, body } = accessGuardHttp(refused);
		return NextResponse.json(body, { status });
	}

	try {
		const outcome = await addTeamMembership({
			actorUserId: actor.userId,
			orgId: id,
			teamId,
			userId: parsed.data.user_id,
		});
		if (!outcome.ok) return rosterRefusalResponse(outcome.refusal);
		const { member, added } = outcome.value;
		// Two literal answers rather than one with a computed status: the OpenAPI drift test reads
		// each `cliJson` call's status, and declares both.
		if (added) {
			return cliJson(cliTeamMemberResponse, { member: toWire(member), added }, { status: 201 });
		}
		return cliJson(cliTeamMemberResponse, { member: toWire(member), added });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
