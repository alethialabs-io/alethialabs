// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { badRequest, conflict, forbidden, notFound, type OpenApiOperation, ok, serverError } from "@/lib/openapi/operation-kit";
import {
	cliAgentConnectionRevokedResponse,
	cliAgentConnectionsResponse,
	cliConnectionConnectedResponse,
	cliConnectionDisconnectedResponse,
	cliConnectionRenamedResponse,
	cliConnectionResponse,
	cliConnectionsResponse,
	connectionConnectBody,
	connectionRenameBody,
} from "@/lib/validations/cli-contract";

/**
 * The `/api/cli/connections` operations — every connection of the caller's organization, read by the
 * Connectors page's own read (`readConnectorsBoard`, projected in lib/cli/connections.ts), and the
 * page's own writes — and `/api/cli/agent-connections`, the caller's own connected agents. Spread
 * into `OPERATIONS` by lib/openapi/operations.ts.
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
	{
		method: "post",
		path: "/api/cli/connections",
		operationId: "connectConnector",
		tag: "Cloud accounts",
		summary: "Connect an API-key connector",
		description:
			"Stores a registry, chart repository, secret store, observability or DNS connector's credential for the whole organization, as the console's connect form does: the catalogue's credential fields by key, the secret ones sealed before they are stored, and a live check against the provider. A credential the provider does not accept is stored anyway, with `verified: false` and the provider's words. No answer repeats a value.",
		permission: { action: "manage_connectors", resource: "connector" },
		body: connectionConnectBody,
		responses: [ok(cliConnectionConnectedResponse, "Stored.", 201), badRequest, forbidden, notFound, conflict, serverError],
	},
	{
		method: "patch",
		path: "/api/cli/connections/{id}",
		operationId: "renameCloudAccount",
		tag: "Cloud accounts",
		summary: "Rename a cloud account",
		description: "Gives a cloud account a new name, as the console's rename does.",
		permission: { action: "manage_identities", resource: "cloud_identity" },
		pathParameters: { id: "The cloud account's id." },
		body: connectionRenameBody,
		responses: [ok(cliConnectionRenamedResponse, "Renamed."), badRequest, forbidden, notFound, serverError],
	},
	{
		method: "delete",
		path: "/api/cli/connections/{id}",
		operationId: "disconnectConnector",
		tag: "Cloud accounts",
		summary: "Disconnect an API-key connector",
		description:
			"Removes an API-key connector's stored credential for the whole organization. A cloud account is disconnected through `/api/cli/providers/{provider}/disconnect`, and a git connection in the console; both are answered 409 here.",
		permission: { action: "manage_connectors", resource: "connector" },
		pathParameters: { id: "The connection's id, as the list gives it." },
		responses: [ok(cliConnectionDisconnectedResponse, "Disconnected."), forbidden, notFound, conflict, serverError],
	},
	{
		method: "get",
		path: "/api/cli/agent-connections",
		operationId: "listAgentConnections",
		tag: "Account",
		summary: "List your connected agents",
		description:
			"The agent apps the caller connected to this organization (OAuth grants), as Settings → Connected agents shows them: their scopes and the projects they may reach. Only the caller's own; a service token is refused with 403. Never a token.",
		permission: { action: "view", resource: "org" },
		responses: [ok(cliAgentConnectionsResponse, "Your connected agents."), forbidden, serverError],
	},
	{
		method: "delete",
		path: "/api/cli/agent-connections/{id}",
		operationId: "revokeAgentConnection",
		tag: "Account",
		summary: "Disconnect one of your connected agents",
		description:
			"Revokes one of the caller's own agent grants in this organization, as the console's Disconnect does, and records it in Activity. Another person's grant, or one already revoked, is not found. A service token is refused with 403.",
		permission: { action: "view", resource: "org" },
		pathParameters: { id: "The grant's id, as the list gives it." },
		responses: [ok(cliAgentConnectionRevokedResponse, "Disconnected."), forbidden, notFound, serverError],
	},
];
