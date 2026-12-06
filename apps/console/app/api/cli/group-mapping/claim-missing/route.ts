// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readGroupClaimMissing } from "@/lib/rpc/procedures/sso-group-mapping";
import { claimMissingWireOf, cliGroupClaimMissingResponse } from "@/lib/validations/cli-contract";
import { thrownResponse } from "../group-mapping-wire";

/**
 * `alethia sso groups settings` (its "Sign-ins without groups" row): how many sign-ins in the last
 * seven days carried no groups claim, and when the latest was — never who. The console page's own
 * read (`readGroupClaimMissing`), gated on `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const missing = await runWithActor(auth.actor, () => readGroupClaimMissing());
		return cliJson(cliGroupClaimMissingResponse, { claim_missing: claimMissingWireOf(missing) });
	} catch (err: unknown) {
		return thrownResponse(err, "claim-missing");
	}
}
