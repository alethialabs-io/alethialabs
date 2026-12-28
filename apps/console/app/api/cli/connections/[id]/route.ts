// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { deleteConnectorCredential } from "@/app/server/actions/connectors";
import { renameCloudAccount } from "@/app/server/actions/identities";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { readCliConnections } from "@/lib/cli/connections";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import {
	cliConnectionDisconnectedResponse,
	cliConnectionRenamedResponse,
	cliConnectionResponse,
	connectionRenameBody,
} from "@/lib/validations/cli-contract";
import { connectionNotFound, connectionsFailure, invalidBody, NO_STORE, refusalResponse } from "../connections-wire";

export const dynamic = "force-dynamic";

/** The route's path parameter. */
type Params = { params: Promise<{ id: string }> };

/**
 * `alethia connector show <id>`: one connection of the caller's organization, found in the same read
 * the list answers (`readCliConnections`). An id the caller cannot see — another organization's, or
 * another member's personal one — is the same 404 as an id that does not exist.
 */
export async function GET(req: Request, { params }: Params) {
	const auth = await authorizeCli(req, "view", { type: "connector" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		const connection = (await readCliConnections(auth.actor)).find((c) => c.id === id);
		if (!connection) return connectionNotFound();
		return cliJson(cliConnectionResponse, { connection });
	} catch (err: unknown) {
		return connectionsFailure(err, "show");
	}
}

/**
 * `alethia connector rename <account> <name>`: rename a cloud account, through the console's own
 * write (`renameCloudAccount`): `manage_identities` on that identity, and the identity loaded by the
 * same rule the board lists it by — anything else is not found.
 */
async function handlePatch(req: Request, { params }: Params) {
	const { id } = await params;
	const auth = await authorizeCli(req, "manage_identities", { type: "cloud_identity", id });
	if ("error" in auth) return auth.error;
	const parsed = connectionRenameBody.safeParse(await req.json().catch(() => ({})));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await renameCloudAccount({ identityId: id, name: parsed.data.name });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliConnectionRenamedResponse, { renamed: { id: result.data.identityId, name: result.data.name } }, { headers: NO_STORE });
		});
	} catch (err: unknown) {
		return connectionsFailure(err, "rename");
	}
}

/**
 * `alethia connector disconnect <id>` for an API-key connector: remove its stored credential, through
 * the console's own write (`deleteConnectorCredential`, `manage_connectors`). The connection is
 * looked up in the caller's own list first, so an id they cannot see is not found. A cloud account is
 * disconnected by `alethia connector remove`, whose route reports what still runs in it; a git
 * connection is unlinked in the console, where its sign-in lives. Both are refused here with where to
 * go instead.
 */
async function handleDelete(req: Request, { params }: Params) {
	const auth = await authorizeCli(req, "manage_connectors", { type: "connector" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const connection = (await readCliConnections(auth.actor)).find((c) => c.id === id);
			if (!connection) return connectionNotFound();
			if (connection.method === "cloud_account") {
				return refusalResponse({ kind: "conflict", message: "A cloud account is disconnected with `alethia connector remove`.", code: "use_connector_remove" });
			}
			if (connection.method !== "api_key") {
				return refusalResponse({ kind: "conflict", message: `${connection.provider_name} is disconnected in the console's Connectors page.`, code: "console_only" });
			}
			const result = await deleteConnectorCredential({ slug: connection.provider });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliConnectionDisconnectedResponse, { disconnected: { id, provider: connection.provider } }, { headers: NO_STORE });
		});
	} catch (err: unknown) {
		return connectionsFailure(err, "disconnect");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on the request is honoured
// (lib/cli/idempotency.ts).
export const PATCH = withCliIdempotency(handlePatch);
export const DELETE = withCliIdempotency(handleDelete);
