// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { saveConnectorCredential } from "@/app/server/actions/connectors";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { readCliConnections } from "@/lib/cli/connections";
import { connectorsPageUrl } from "@/lib/cli/github-app-refusal";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import { cliConnectionConnectedResponse, cliConnectionsResponse, connectionConnectBody } from "@/lib/validations/cli-contract";
import { connectionsFailure, invalidBody, NO_STORE, refusalResponse } from "./connections-wire";

export const dynamic = "force-dynamic";

/**
 * `alethia connector list`: every connection of the caller's organization — cloud accounts, git
 * sign-ins, the GitHub App, git bot credentials and API-key connectors — with its state. Read by the
 * Connectors page's own read (`readConnectorsBoard`) as the token's actor, so the page and the CLI
 * cannot disagree. Reading needs `view` on the org's connectors, as the page's other connector reads
 * do. No secret is in the answer (lib/validations/cli-connections.ts).
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "connector" });
	if ("error" in auth) return auth.error;
	try {
		const [connections, connectors_url] = await Promise.all([readCliConnections(auth.actor), connectorsPageUrl(auth.actor)]);
		return cliJson(cliConnectionsResponse, { connections, connectors_url });
	} catch (err: unknown) {
		return connectionsFailure(err, "list");
	}
}

/**
 * `alethia connector connect <slug>`: store an API-key connector's credential for the organization,
 * through the console connect form's own write (`saveConnectorCredential`): `manage_connectors` on
 * the org's connectors, the catalogue's field rules, a live check against the provider, and the
 * secret fields sealed before they are stored. The answer says whether the provider accepted it and
 * never repeats a value; nothing here logs the body.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_connectors", { type: "connector" });
	if ("error" in auth) return auth.error;
	const parsed = connectionConnectBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await saveConnectorCredential({ slug: parsed.data.slug, fields: parsed.data.fields });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(
				cliConnectionConnectedResponse,
				{ connected: { provider: parsed.data.slug, verified: result.data.verified, message: result.data.message ?? null } },
				{ status: 201, headers: NO_STORE },
			);
		});
	} catch (err: unknown) {
		return connectionsFailure(err, "connect");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on the request is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
