// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readClaimValuesSeen } from "@/lib/rpc/procedures/sso-group-mapping";
import { claimValueSeenWireOf, cliClaimValuesSeenResponse } from "@/lib/validations/cli-contract";
import { thrownResponse } from "../group-mapping-wire";

/**
 * `alethia sso groups seen`, and the picker of `alethia sso groups create`: the group-claim values the
 * organization's SSO providers have sent, newest first, at most 200 — values only, never who sent
 * them. The console page's own read (`readClaimValuesSeen`), gated on `member:manage_members`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const values = await runWithActor(auth.actor, () => readClaimValuesSeen());
		return cliJson(cliClaimValuesSeenResponse, { claim_values: values.map(claimValueSeenWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "claim-values");
	}
}
