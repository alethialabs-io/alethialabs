// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readScimGroups } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	cliGroupMappingScimGroupsResponse,
	scimGroupWireOf,
} from "@/lib/validations/cli-contract";
import { thrownResponse } from "../group-mapping-wire";

/**
 * `alethia sso groups scim-groups`: the SCIM groups the identity provider pushed for the organization,
 * by name — the groups a mapping can read while the group source is `scim`. The console page's own
 * read (`readScimGroups`), gated on `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const groups = await runWithActor(auth.actor, () => readScimGroups());
		return cliJson(cliGroupMappingScimGroupsResponse, { scim_groups: groups.map(scimGroupWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "scim-groups");
	}
}
