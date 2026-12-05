// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { setSsoEnforcement } from "@/app/server/actions/sso-enforcement";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readSsoEnforcement } from "@/lib/rpc/procedures/sso-enforcement";
import {
	cliSsoPolicyResponse,
	cliSsoPolicyUpdatedResponse,
	ssoPolicyBody,
	ssoPolicyWireOf,
} from "@/lib/validations/cli-contract";
import { invalidBody, refusalResponse, thrownResponse } from "./sso-policy-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso policy get`: whether the organization enforces single sign-on, whether its plan
 * includes it (read-only without), whether the caller may change it, and the verified domains. The
 * console settings' own read (`readSsoEnforcement`), gated on `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const policy = await runWithActor(auth.actor, () => readSsoEnforcement());
		return cliJson(cliSsoPolicyResponse, { policy: ssoPolicyWireOf(policy) });
	} catch (err: unknown) {
		return thrownResponse(err, "get");
	}
}

/**
 * `alethia sso policy on|off`: turns enforced single sign-on on or off through the console's own
 * write (`setSsoEnforcement`): an active owner, the `enforcedSso` entitlement, a verified provider to
 * switch on, and the owners' email-code route kept. Answers the policy as it now stands and whether
 * this call changed it.
 */
async function handlePut(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = ssoPolicyBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await setSsoEnforcement({
				enforced: parsed.data.enforced,
				ownerEmailCodeBypass: parsed.data.owner_email_code_bypass,
			});
			if (!result.ok) return refusalResponse(result.error);
			const policy = await readSsoEnforcement();
			return cliJson(cliSsoPolicyUpdatedResponse, { policy: ssoPolicyWireOf(policy), changed: result.data.changed });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "set");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PUT = withCliIdempotency(handlePut);
