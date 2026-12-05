// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { linkTeamToGroup } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readGroupMappings } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	cliTeamLinkResponse,
	mappingWireOf,
	reconcileWireOf,
	teamLinkBody,
} from "@/lib/validations/cli-contract";
import { invalidBody, refusalResponse, sourceOf, thrownResponse } from "../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups mappings link-team`: the confirm of the link-team preview, through the console's
 * own write (`linkTeamToGroup`). The body names the people the preview said would be taken off the
 * team; when that is no longer who would be, the link is refused 409 with code `preview_stale` and
 * nothing changes. On confirm those people are taken off, the link is written, and every active member
 * is reconciled, which puts the group's members on the team. 201 with the link.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = teamLinkBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await linkTeamToGroup({
				teamId: parsed.data.team_id,
				source: sourceOf(parsed.data),
				confirmRemovals: parsed.data.confirm_removals,
			});
			if (!result.ok) return refusalResponse(result.error);
			const created = (await readGroupMappings()).find((m) => m.id === result.data.id);
			if (!created) return NextResponse.json({ error: "Mapping not found." }, { status: 404 });
			return cliJson(
				cliTeamLinkResponse,
				{ mapping: mappingWireOf(created), removed: result.data.removed, reconciled: reconcileWireOf(result.data.reconciled) },
				{ status: 201 },
			);
		});
	} catch (err: unknown) {
		return thrownResponse(err, "team-links");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
