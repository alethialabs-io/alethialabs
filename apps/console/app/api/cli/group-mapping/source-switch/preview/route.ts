// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import { readGroupSourceSwitchPreview } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	cliSourceSwitchPreviewResponse,
	sourceSwitchPreviewBody,
	sourceSwitchPreviewWireOf,
} from "@/lib/validations/cli-contract";
import { invalidBody, thrownResponse } from "../../group-mapping-wire";

/**
 * `alethia sso groups set-source`, before it saves: what switching the group source would change at
 * once — per linked team who would be taken off and put on, per role mapping whom it reaches, and the
 * totals. The console's own read (`readGroupSourceSwitchPreview`): `member:manage_members` and the
 * `groupMapping` entitlement, because it names who would lose a team. It changes nothing; a POST only
 * because it takes a body.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = sourceSwitchPreviewBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		const preview = await runWithActor(auth.actor, () =>
			readGroupSourceSwitchPreview({ groupSource: parsed.data.group_source }),
		);
		return cliJson(cliSourceSwitchPreviewResponse, { preview: sourceSwitchPreviewWireOf(preview) });
	} catch (err: unknown) {
		return thrownResponse(err, "source-switch/preview");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
