// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { createClaimGroup } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readClaimGroups } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	claimGroupWireOf,
	cliClaimGroupResponse,
	cliClaimGroupsResponse,
	createClaimGroupBody,
} from "@/lib/validations/cli-contract";
import { invalidBody, refusalResponse, thrownResponse } from "../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups list`: the organization's claim groups, by provider then label, each with how
 * many people the latest sign-ins placed in it. The console page's own read (`readClaimGroups`),
 * gated on `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const groups = await runWithActor(auth.actor, () => readClaimGroups());
		return cliJson(cliClaimGroupsResponse, { claim_groups: groups.map(claimGroupWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "claim-groups");
	}
}

/**
 * `alethia sso groups create`: a claim group — a value one of the organization's SSO providers sends
 * in its group claim — through the console's own write (`createClaimGroup`). 201 with the group.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = createClaimGroupBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await createClaimGroup({
				ssoProviderId: parsed.data.sso_provider_id,
				claimValue: parsed.data.claim_value,
				label: parsed.data.label,
			});
			if (!result.ok) return refusalResponse(result.error);
			const created = (await readClaimGroups()).find((g) => g.id === result.data.id);
			if (!created) return NextResponse.json({ error: "Group not found." }, { status: 404 });
			return cliJson(cliClaimGroupResponse, { claim_group: claimGroupWireOf(created) }, { status: 201 });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "claim-groups");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
