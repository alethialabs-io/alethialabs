// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { readCliConnections } from "@/lib/cli/connections";
import { cliJson } from "@/lib/cli/respond";
import { cliConnectionsResponse } from "@/lib/validations/cli-contract";
import { connectionsFailure } from "./connections-wire";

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
		const connections = await readCliConnections(auth.actor);
		return cliJson(cliConnectionsResponse, { connections });
	} catch (err: unknown) {
		return connectionsFailure(err, "list");
	}
}
