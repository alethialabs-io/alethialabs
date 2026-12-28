// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { disconnectAgent } from "@/app/server/actions/agents/connections";
import { connectionsFailure, NO_STORE, personOnly, refusalResponse } from "@/app/api/cli/connections/connections-wire";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import { cliAgentConnectionRevokedResponse } from "@/lib/validations/cli-contract";

export const dynamic = "force-dynamic";

/**
 * `alethia agent connections revoke <id>`: disconnect one of the caller's own connected agents,
 * through the Connected agents page's own write (`disconnectAgent`): only the caller's grant in the
 * addressed org is revoked, and the revoke is recorded in Activity under the app's name. Another
 * person's grant, or one already revoked, is not found. A service token is refused: a grant is a
 * person's, and the token's user is only the profile that minted it.
 */
async function handleDelete(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	if (auth.credential !== "session") return personOnly("Connected agents");
	const { id } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await disconnectAgent({ grantId: id });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliAgentConnectionRevokedResponse, { revoked: { id: result.data.grantId } }, { headers: NO_STORE });
		});
	} catch (err: unknown) {
		return connectionsFailure(err, "agent-connections/revoke");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on the request is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
