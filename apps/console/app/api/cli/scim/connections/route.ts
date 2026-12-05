// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createScimConnection } from "@/app/server/actions/scim";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readScimConnections } from "@/lib/rpc/procedures/scim";
import {
	cliScimConnectionsResponse,
	cliScimCredentialIssuedResponse,
	scimConnectBody,
	scimConnectionWireOf,
	scimIssuedWireOf,
} from "@/lib/validations/cli-contract";
import { credentialInputOf, invalidBody, NO_STORE, refusalResponse, thrownResponse } from "../scim-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia scim list`: the organization's SCIM connections that are not decommissioned, each with its
 * credentials' metadata (never a token). The console page's own read (`readScimConnections`),
 * `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const connections = await runWithActor(auth.actor, () => readScimConnections());
		return cliJson(cliScimConnectionsResponse, { connections: connections.map(scimConnectionWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "connections");
	}
}

/**
 * `alethia scim connect`: a new connection, its name and auth mode, with its first credential, through the console's own
 * write (`createScimConnection`): `member:manage_members` and the `scim` entitlement. 201 with the
 * credential and its token, which this answer carries once and nothing stores.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = scimConnectBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await createScimConnection({
				name: parsed.data.name,
				...(parsed.data.auth_mode === undefined ? {} : { authMode: parsed.data.auth_mode }),
				...credentialInputOf(parsed.data),
			});
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliScimCredentialIssuedResponse, { credential: scimIssuedWireOf(result.data) }, { status: 201, headers: NO_STORE });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "connect");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
