// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for an organization's connections: the JSON `GET /api/cli/connections` and
// `GET /api/cli/connections/:id` answer and `alethia connector list` / `alethia connector show`
// decode.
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
});

export type ConnectionWire = z.infer<typeof connectionWire>;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/** GET /api/cli/connections result: every connection of the organization the caller may see. */
export const cliConnectionsResponse = z.object({ connections: z.array(connectionWire) });

/** GET /api/cli/connections/:id result. */
export const cliConnectionResponse = z.object({ connection: connectionWire });

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const connectionsCliContract = {
	ConnectionsResponse: cliConnectionsResponse,
	ConnectionResponse: cliConnectionResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const connectionsCliFixtures: Record<keyof typeof connectionsCliContract, string> = {
	ConnectionsResponse: "connections.json",
	ConnectionResponse: "connection.json",
};
