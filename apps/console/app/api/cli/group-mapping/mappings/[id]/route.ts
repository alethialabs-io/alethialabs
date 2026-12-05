// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { deleteGroupMapping } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import {
	cliGroupMappingDeletedResponse,
	reconcileWireOf,
} from "@/lib/validations/cli-contract";
import { refusalResponse, thrownResponse } from "../../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups mappings delete`: deletes a mapping and undoes what it gave, through the console's
 * own write (`deleteGroupMapping`): a linked team's members (owners aside) are taken off it; a role
 * mapping's members are reconciled, which restores their role from before where nothing else applies.
 */
async function handleDelete(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await deleteGroupMapping({ id });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliGroupMappingDeletedResponse, { deleted: true, undone: reconcileWireOf(result.data.undone) });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "mappings");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
