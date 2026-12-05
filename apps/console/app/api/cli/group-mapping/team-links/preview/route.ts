// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readLinkTeamPreview } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	cliTeamLinkPreviewResponse,
	previewWireOf,
	teamLinkPreviewBody,
} from "@/lib/validations/cli-contract";
import { invalidBody, sourceOf, thrownResponse } from "../../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups mappings link-team --dry-run`, and the first half of every link: what linking a
 * team to a group would change — who would be taken off the team and who put on it. The console
 * page's own read (`readLinkTeamPreview`): `member:manage_members` and the `groupMapping` entitlement,
 * because it names who would lose a team. It changes nothing; a POST only because it takes a body.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = teamLinkPreviewBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		const preview = await runWithActor(auth.actor, () => readLinkTeamPreview({ teamId: parsed.data.team_id, source: sourceOf(parsed.data) }));
		return cliJson(cliTeamLinkPreviewResponse, { preview: previewWireOf(preview) });
	} catch (err: unknown) {
		return thrownResponse(err, "team-links/preview");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
