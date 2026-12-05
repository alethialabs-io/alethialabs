// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { decommissionScimConnection } from "@/app/server/actions/scim";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { cliScimConnectionDecommissionedResponse } from "@/lib/validations/cli-contract";
import { refusalResponse, thrownResponse } from "../../scim-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia scim disconnect`: decommissions a connection, through the console's own write
 * (`decommissionScimConnection`): `member:manage_members`, and NOT the entitlement, so an organization
 * whose plan or licence lapsed can still shut off what it set up. The connection and every credential
 * of it stop working; the members it provisioned stay members.
 */
async function handleDelete(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await decommissionScimConnection({ connectionId: id });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliScimConnectionDecommissionedResponse, { decommissioned: true });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "disconnect");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
