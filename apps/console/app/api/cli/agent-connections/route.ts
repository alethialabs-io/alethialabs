// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { connectionsFailure, personOnly } from "@/app/api/cli/connections/connections-wire";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readConnectedAgents } from "@/lib/rpc/procedures/agents";
import { cliAgentConnectionsResponse } from "@/lib/validations/cli-contract";

export const dynamic = "force-dynamic";

/**
 * `alethia agent connections list`: the caller's OWN connected agents in the organization — the OAuth
 * grants they gave agent apps — read by the Connected agents page's own read (`readConnectedAgents`,
 * `org:view`, the grants' row security on the person and the org). A grant is a person's, so a
 * service token, whose user is only the profile that minted it, is refused rather than shown the
 * minter's. Never a token.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	if (auth.credential !== "session") return personOnly("Connected agents");
	try {
		const { connected } = await readConnectedAgents(auth.actor);
		return cliJson(cliAgentConnectionsResponse, {
			agent_connections: connected.map((g) => ({
				id: g.grantId,
				client_id: g.clientId,
				name: g.identity.name,
				verified: g.verified,
				scopes: [...g.scopes],
				project_ids: g.projectIds,
				connected_at: g.connectedAt,
			})),
		});
	} catch (err: unknown) {
		return connectionsFailure(err, "agent-connections");
	}
}
