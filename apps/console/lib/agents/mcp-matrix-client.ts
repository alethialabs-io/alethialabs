// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The OAuth client `pnpm mcp:matrix --login` signs in as (#7995): its Client ID Metadata Document
// (CIMD), served by app/api/oauth/clients/mcp-matrix.json/route.ts on the console's own origin.
//
// WHY THE CONSOLE PUBLISHES IT. A CIMD client's id is the https URL of its metadata document, and
// the authorization server fetches that URL to learn the client's name and redirect URIs. The matrix
// is a script in this repository with no web host of its own, so the console it tests serves the
// document. Each deployment therefore has its own matrix client, named by its own origin.
//
// WHAT THE DOCUMENT SAYS, and what enforces it:
// - A public native client: `token_endpoint_auth_method` `none` (the matrix holds no secret) and
//   `application_type` `native`. Better Auth's oauth-provider lets only the PORT of an http loopback
//   redirect vary for a client that is not `web` (`findRegisteredRedirectUri`, RFC 8252 §7.3), so the
//   one registered URI below admits `http://127.0.0.1:<any port>/callback` and nothing else.
// - PKCE is not a field: a CIMD document may not carry `require_pkce` (the cimd plugin refuses it),
//   and the provider requires PKCE of every public client (`isPKCEOptionalForRegisteredClient`
//   and `isPKCERequired` in @better-auth/oauth-provider). It supports S256 only, which the matrix
//   always sends.
// - `scope` is the client's ceiling: the provider refuses an authorize request naming any scope
//   outside it, so a token issued to this client can carry `read`, `plan` and `apply` at most, and
//   never `destroy` or `design`. The person's consent and role narrow it further.
//
// NOT IN THE AGENT CATALOGUE (lib/agents/catalog.ts). The catalogue is the list of apps the
// connected-agents board offers to every user, matched on hosts only an app's owner publishes under.
// This is a test harness for maintainers, and its host is whichever console it runs against, so a
// static entry would either miss every deployment but one or advertise the harness to every user.
// It is still shown as verified: the consent screen marks a client verified when Alethia fetched its
// identity from its own published document, which is exactly how this client registers, and it
// names the console's host as the publisher.
//
// The script's half of the agreement is scripts/mcp-matrix/oauth.mjs; the test
// tests/lib/agents/mcp-matrix-client.test.ts fails when the two disagree.

import type { AgentScope } from "@/lib/approvals/scopes";

/** Where the console serves the document, relative to its origin. The client id is origin + this. */
export const MCP_MATRIX_CLIENT_PATH = "/api/oauth/clients/mcp-matrix.json";

/** The one registered redirect URI. The port is left out: the provider lets it vary on loopback. */
export const MCP_MATRIX_REDIRECT_URI = "http://127.0.0.1/callback";

/** The agent scopes the matrix needs: read for the lists, plan and apply for `request_apply`. */
export const MCP_MATRIX_SCOPES: readonly AgentScope[] = ["read", "plan", "apply"];

/** The name the consent screen and the connected-agents board show. */
const MCP_MATRIX_CLIENT_NAME = "Alethia MCP matrix";

/** The Client ID Metadata Document, as the console serves it. */
interface McpMatrixClientMetadata {
	client_id: string;
	client_name: string;
	client_uri: string;
	redirect_uris: string[];
	grant_types: string[];
	response_types: string[];
	token_endpoint_auth_method: "none";
	application_type: "native";
	scope: string;
}

/** The matrix client's id on the console at `origin`: the URL its document is served at. */
export function mcpMatrixClientId(origin: string): string {
	return `${new URL(origin).origin}${MCP_MATRIX_CLIENT_PATH}`;
}

/** The matrix client's metadata document for the console at `origin`. */
export function mcpMatrixClientMetadata(origin: string): McpMatrixClientMetadata {
	const base = new URL(origin).origin;
	return {
		client_id: mcpMatrixClientId(base),
		client_name: MCP_MATRIX_CLIENT_NAME,
		client_uri: base,
		redirect_uris: [MCP_MATRIX_REDIRECT_URI],
		grant_types: ["authorization_code"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		application_type: "native",
		scope: MCP_MATRIX_SCOPES.join(" "),
	};
}
