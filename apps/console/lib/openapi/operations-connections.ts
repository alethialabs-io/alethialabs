// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { forbidden, notFound, type OpenApiOperation, ok, serverError } from "@/lib/openapi/operation-kit";
import { cliConnectionResponse, cliConnectionsResponse } from "@/lib/validations/cli-contract";

/**
 * The `/api/cli/connections` operations: every connection of the caller's organization, read by the
 * Connectors page's own read (`readConnectorsBoard`, projected in lib/cli/connections.ts). Spread into
 * `OPERATIONS` by lib/openapi/operations.ts.
 */
export const CONNECTIONS_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/connections",
		operationId: "listConnections",
		tag: "Cloud accounts",
		summary: "List connections",
		description:
			"Every connection of the organization, with its state: cloud accounts, the caller's own git sign-ins, the GitHub App's installations, GitLab and Bitbucket bot credentials, and API-key connectors (registries, chart repositories, secret stores, observability, DNS). The same read the console's Connectors page shows. A service token for a shared organization sees the organization's shared connections only. No credential is ever returned.",
		permission: { action: "view", resource: "connector" },
		responses: [ok(cliConnectionsResponse, "The connections."), forbidden, serverError],
	},
	{
		method: "get",
		path: "/api/cli/connections/{id}",
		operationId: "getConnection",
		tag: "Cloud accounts",
		summary: "Get a connection",
		description: "One connection from the list, by its id. An id the caller cannot see is answered as not found.",
		permission: { action: "view", resource: "connector" },
		pathParameters: { id: "The connection's id, as the list gives it." },
		responses: [ok(cliConnectionResponse, "The connection."), forbidden, notFound, serverError],
	},
];
