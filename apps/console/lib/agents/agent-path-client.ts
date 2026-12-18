// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The OAuth client the B3 agent-path run signs in as (scripts/e2e/agent/b3-agent-path.mjs, #9247):
// its Client ID Metadata Document, served by app/api/oauth/clients/agent-path.json/route.ts on the
// console's own origin. It is the same kind of client as the MCP matrix's (./mcp-matrix-client.ts,
// which explains the CIMD mechanics), published under its own id for one reason: its scope ceiling.
//
// WHY A SECOND CLIENT. Beta predicate B3 asks for the whole golden path driven by an outside agent
// (docs/beta/README.md §B3): create the design, plan, apply, see it running, destroy. That needs the
// `design` and `destroy` scopes, which the matrix client's ceiling deliberately leaves out. Widening
// the matrix's would hand every matrix run a destroy-capable token it never uses; a separate
// document keeps each harness at the least it needs.
//
// WHAT THE SCOPES DO NOT GRANT. No scope approves. `request_apply` and `request_destroy` still return
// a pending approval that a person decides in the console (for a destroy, by typing the environment
// name), and the queue gate refuses a DEPLOY or DESTROY without a consumed approval. The person's
// consent and role narrow the granted scopes further, as for any client. A client registered through
// Dynamic Client Registration can already ask for all five scopes, so this ceiling grants nothing a
// person could not already consent to.
//
// A REFRESH TOKEN, BECAUSE A RUN WAITS ON PEOPLE (#9287). An access token lives an hour, and one
// destroy approval on 2026-12-10 took two. So the document declares the `refresh_token` grant and
// lists `offline_access` among its scopes (the provider refuses a scope the document does not
// list), and the run asks for it. The authorization server rotates the refresh token on every use,
// revokes the client's whole family for the person when a rotated one comes back, and lets a
// refresh ask only for scopes the grant already holds. Every MCP request is still bound to the
// person's live grant (lib/agents/grant-binding.ts), and disconnecting the agent deletes its refresh
// tokens, so a refreshed token is never worth more than the consent behind it.
//
// NOT IN THE AGENT CATALOGUE, for the matrix's reason: it is a maintainer's harness, and its host is
// whichever console it runs against.

import type { AgentScope } from "@/lib/approvals/scopes";
import type { OIDC_SCOPES } from "@/lib/auth/mcp-scopes";

/** Where the console serves the document, relative to its origin. The client id is origin + this. */
export const AGENT_PATH_CLIENT_PATH = "/api/oauth/clients/agent-path.json";

/** The one registered redirect URI. The port is left out: the provider lets it vary on loopback. */
export const AGENT_PATH_REDIRECT_URI = "http://127.0.0.1/callback";

/** The agent scopes the golden path needs: every one, because the path creates and destroys. */
export const AGENT_PATH_SCOPES: readonly AgentScope[] = ["read", "design", "plan", "apply", "destroy"];

/** The scope that asks for a refresh token, beside the agent scopes. */
export const AGENT_PATH_OFFLINE_SCOPE: (typeof OIDC_SCOPES)[number] = "offline_access";

/** The grants the client uses: the code with PKCE to sign in, and the refresh grant to stay signed in. */
export const AGENT_PATH_GRANT_TYPES: readonly string[] = ["authorization_code", "refresh_token"];

/** The name the consent screen and the connected-agents board show. */
const AGENT_PATH_CLIENT_NAME = "Alethia agent-path run";

/** The Client ID Metadata Document, as the console serves it. */
interface AgentPathClientMetadata {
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

/** The agent-path client's id on the console at `origin`: the URL its document is served at. */
export function agentPathClientId(origin: string): string {
	return `${new URL(origin).origin}${AGENT_PATH_CLIENT_PATH}`;
}

/** The agent-path client's metadata document for the console at `origin`. */
export function agentPathClientMetadata(origin: string): AgentPathClientMetadata {
	const base = new URL(origin).origin;
	return {
		client_id: agentPathClientId(base),
		client_name: AGENT_PATH_CLIENT_NAME,
		client_uri: base,
		redirect_uris: [AGENT_PATH_REDIRECT_URI],
		grant_types: [...AGENT_PATH_GRANT_TYPES],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		application_type: "native",
		scope: [...AGENT_PATH_SCOPES, AGENT_PATH_OFFLINE_SCOPE].join(" "),
	};
}
