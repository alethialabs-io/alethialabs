// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readScimBootstrap } from "@/lib/rpc/procedures/scim";
import { cliScimStatusResponse, scimStatusWireOf } from "@/lib/validations/cli-contract";
import { thrownResponse } from "./scim-wire";

/**
 * `alethia scim status`: whether the organization's plan includes SCIM, whether this instance serves
 * it, whether the caller may manage it, and the SCIM base URL and OAuth token URL an identity
 * provider is configured with. The console page's own read (`readScimBootstrap`), `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const status = await runWithActor(auth.actor, () => readScimBootstrap());
		return cliJson(cliScimStatusResponse, { scim: scimStatusWireOf(status) });
	} catch (err: unknown) {
		return thrownResponse(err, "status");
	}
}
