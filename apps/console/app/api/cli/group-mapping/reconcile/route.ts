// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { reconcileGroupMappingsNow } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import {
	cliGroupMappingReconcileResponse,
	reconcileWireOf,
} from "@/lib/validations/cli-contract";
import { refusalResponse, thrownResponse } from "../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups reconcile`: re-applies the organization's mappings to every active member now, as
 * the daily sweep does, through the console's own write (`reconcileGroupMappingsNow`).
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await reconcileGroupMappingsNow();
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliGroupMappingReconcileResponse, { reconciled: reconcileWireOf(result.data.reconciled) });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "reconcile");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
