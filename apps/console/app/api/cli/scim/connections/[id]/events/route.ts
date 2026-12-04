// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readScimConnectionEvents } from "@/lib/rpc/procedures/scim";
import { cliScimEventsResponse, scimEventWireOf } from "@/lib/validations/cli-contract";
import { thrownResponse } from "../../../scim-wire";

/**
 * `alethia scim events`: the newest events of one of the organization's connections (created,
 * credential issued, rotated, revoked, decommissioned). The console's own read
 * (`readScimConnectionEvents`), `member:view`; a connection of another organization answers as an
 * unknown one does, with no events.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		const events = await runWithActor(auth.actor, () => readScimConnectionEvents(id));
		return cliJson(cliScimEventsResponse, { events: events.map(scimEventWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "events");
	}
}
