// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for an organization's connections — `/api/cli/connections` behind `alethia
// connector list|show|connect|rename|disconnect` — and for a person's own connected agents —
// `/api/cli/agent-connections` behind `alethia agent connections list|revoke`.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is only joined. A route
// imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test counts an
// answer as contracted only through that specifier). Import nothing at runtime from cli-contract.ts:
// it imports this module, and the cycle would leave this module's imports undefined while it loads.
//
// The rows are a projection of the Connectors page's own read (`readConnectorsBoard`), made in
// lib/cli/connections.ts. NO SECRET IS ON THIS WIRE: the board itself carries no token, key or sealed
// envelope, and each field below is named one by one so a new board field never travels by default.

import { z } from "zod";

/** What kind of thing a connection connects, in the Connectors page's group order. */
export const CONNECTION_KINDS = ["cloud", "git", "registry", "chart_repo", "secrets", "observability", "dns"] as const;

/**
 * How the connection was made: a cloud account (federation or a scoped token), a person's own git
 * sign-in, the organization's GitHub App installation, a GitLab/Bitbucket bot credential, or an API
 * key stored for a catalogue connector.
 */
export const CONNECTION_METHODS = ["cloud_account", "git_link", "github_app", "git_bot", "api_key"] as const;

/**
 * The one state vocabulary every connection reads in:
 *
 * - `connected` — working.
 * - `degraded` — a cloud account that signs in but misses some provisioning permissions.
 * - `testing` — a cloud account whose verification is running.
 * - `failed` — the last verification failed, a git link's refresh failed, or a bot credential was
 *   revoked by its provider.
 * - `expired` — a git link whose token expired and will be refreshed on its next use.
 * - `unverified` — an API key saved but not accepted by its provider when it was checked.
 * - `suspended` — a GitHub App installation an owner suspended on GitHub.
 * - `pending_owner` — a GitHub App install waiting for an owner of the GitHub organization.
 */
export const CONNECTION_STATES = [
	"connected",
	"degraded",
	"testing",
	"failed",
	"expired",
	"unverified",
	"suspended",
	"pending_owner",
] as const;

/** One connection of the organization, as the CLI shows it. */
export const connectionWire = z.object({
	/**
	 * The connection's id: a cloud identity, a stored API-key credential, a GitHub App installation, a
	 * git bot credential or install request (uuids), or `link:<provider>` for the caller's own git
	 * sign-in, which has no row id of its own.
	 */
	id: z.string(),
	kind: z.enum(CONNECTION_KINDS),
	method: z.enum(CONNECTION_METHODS),
	/** The catalogue connector's slug: `aws`, `github`, `cloudflare`, `ghcr`. */
	provider: z.string(),
	/** The catalogue connector's display name. */
	provider_name: z.string(),
	/**
	 * What tells this connection apart from another of the same provider. For a cloud account it is the
	 * label `alethia connector list` has always shown and `--cloud-account` accepts (`AWS
	 * (123456789012)`); for a GitHub App installation the GitHub account; for a bot credential its host
	 * and namespace; otherwise the provider's name.
	 */
	label: z.string(),
	/** The name a person gave a cloud account in the console, or null. */
	name: z.string().nullable(),
	state: z.enum(CONNECTION_STATES),
	/** Why the connection is not `connected`, in the words the console shows; null otherwise. */
	detail: z.string().nullable(),
	/** The provisioning permissions a `degraded` cloud account is missing; empty otherwise. */
	missing_permissions: z.array(z.string()),
	/** Who the connection is shared with: the whole organization, or only the caller. Null when unknown. */
	scope: z.enum(["org", "personal"]).nullable(),
	/** When it was made (ISO 8601), or null when the control plane does not record it. */
	created_at: z.string().nullable(),
	/** A cloud account: when it was last verified, passed or failed (ISO 8601); null otherwise. */
	checked_at: z.string().nullable(),
	/** A cloud account: when a verification last PASSED (ISO 8601); null when none is on record. */
	last_passed_at: z.string().nullable(),
});

export type ConnectionWire = z.infer<typeof connectionWire>;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/** GET /api/cli/connections result: every connection of the organization the caller may see. */
export const cliConnectionsResponse = z.object({
	connections: z.array(connectionWire),
	/**
	 * The organization's Connectors page in the console. A connection that is made in a browser — a
	 * git sign-in, the GitHub App's install — is handed off there with `?connect=<provider>`.
	 */
	connectors_url: z.string(),
});

/** GET /api/cli/connections/:id result. */
export const cliConnectionResponse = z.object({ connection: connectionWire });

/** The most fields a connector's credential has; the catalogue's largest has a handful. */
const MAX_CREDENTIAL_FIELDS = 32;

/**
 * POST /api/cli/connections body: store an API-key connector's credential for the organization, the
 * console connect form's write (`saveConnectorCredential`). `fields` are the catalogue's
 * `credential.fields` by key; which of them are secret, and which are required, is the catalogue's
 * and the action checks it. The CLI reads secret values from a prompt, stdin or the environment,
 * never from a flag. No answer repeats a value.
 */
export const connectionConnectBody = z
	.object({
		slug: z.string().trim().min(1).max(100),
		fields: z
			.record(z.string().min(1).max(64), z.string().max(16_384))
			.refine((f) => Object.keys(f).length <= MAX_CREDENTIAL_FIELDS),
	})
	.strict();

/** What storing a credential came to. Never a value. */
export const connectionConnectedWire = z.object({
	provider: z.string(),
	/** Whether the provider accepted the credential when it was checked. It is stored either way. */
	verified: z.boolean(),
	/** The provider's own words when it did not, or null. */
	message: z.string().nullable(),
});

/** POST /api/cli/connections result. */
export const cliConnectionConnectedResponse = z.object({ connected: connectionConnectedWire });

/** PATCH /api/cli/connections/:id body: a cloud account's new name, as the console's rename takes it. */
export const connectionRenameBody = z.object({ name: z.string() }).strict();

/** PATCH /api/cli/connections/:id result. */
export const cliConnectionRenamedResponse = z.object({ renamed: z.object({ id: z.string(), name: z.string() }) });

/** DELETE /api/cli/connections/:id result: the API-key connector whose stored credential was removed. */
export const cliConnectionDisconnectedResponse = z.object({
	disconnected: z.object({ id: z.string(), provider: z.string() }),
});

/**
 * One of the caller's OWN connected agents: an OAuth grant they gave an agent app in this
 * organization (Settings → Connected agents). Never a token.
 */
export const agentConnectionWire = z.object({
	/** The grant's id: what `alethia agent connections revoke` takes. */
	id: z.string(),
	client_id: z.string(),
	/** The app's name, as the console shows it. */
	name: z.string(),
	/** Whether the app arrived through its own published metadata document. */
	verified: z.boolean(),
	scopes: z.array(z.string()),
	/** The projects it may reach; null means every project in the organization. */
	project_ids: z.array(z.string()).nullable(),
	connected_at: z.string(),
});

/** GET /api/cli/agent-connections result. */
export const cliAgentConnectionsResponse = z.object({ agent_connections: z.array(agentConnectionWire) });

/** DELETE /api/cli/agent-connections/:id result. */
export const cliAgentConnectionRevokedResponse = z.object({ revoked: z.object({ id: z.string() }) });

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const connectionsCliContract = {
	ConnectionsResponse: cliConnectionsResponse,
	ConnectionResponse: cliConnectionResponse,
	ConnectionConnectedResponse: cliConnectionConnectedResponse,
	ConnectionRenamedResponse: cliConnectionRenamedResponse,
	ConnectionDisconnectedResponse: cliConnectionDisconnectedResponse,
	AgentConnectionsResponse: cliAgentConnectionsResponse,
	AgentConnectionRevokedResponse: cliAgentConnectionRevokedResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const connectionsCliFixtures: Record<keyof typeof connectionsCliContract, string> = {
	ConnectionsResponse: "connections.json",
	ConnectionResponse: "connection.json",
	ConnectionConnectedResponse: "connection_connected.json",
	ConnectionRenamedResponse: "connection_renamed.json",
	ConnectionDisconnectedResponse: "connection_disconnected.json",
	AgentConnectionsResponse: "agent_connections.json",
	AgentConnectionRevokedResponse: "agent_connection_revoked.json",
};
