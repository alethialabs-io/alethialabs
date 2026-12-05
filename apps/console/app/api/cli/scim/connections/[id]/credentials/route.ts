// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { issueScimCredential } from "@/app/server/actions/scim";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { cliScimCredentialIssuedResponse, scimCredentialBody, scimIssuedWireOf } from "@/lib/validations/cli-contract";
import { credentialInputOf, invalidBody, NO_STORE, refusalResponse, thrownResponse } from "../../../scim-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia scim rotate`: issues another credential for a connection, through the console's own write
 * (`issueScimCredential`): `member:manage_members` and the `scim` entitlement. A connection already
 * holding two live credentials is refused with 409. 201 with the credential and its token, which this
 * answer carries once and nothing stores.
 */
async function handlePost(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	const parsed = scimCredentialBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await issueScimCredential({ connectionId: id, ...credentialInputOf(parsed.data) });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliScimCredentialIssuedResponse, { credential: scimIssuedWireOf(result.data) }, { status: 201, headers: NO_STORE });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "rotate");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
