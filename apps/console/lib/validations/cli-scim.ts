// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for SCIM connections and credentials (#8659): the JSON the `/api/cli/scim`
// routes answer and the `alethia scim` commands decode, and the request bodies those routes validate.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is not edited. A route
// imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test counts an
// answer as contracted only through that specifier). Import nothing at runtime from cli-contract.ts:
// it imports this module, and the cycle would leave this module's imports undefined while it loads.
//
// THE TOKEN. `scimIssuedCredentialWire.token` is the bearer token and the OAuth client secret of a
// credential that was just issued. It is on the CLI wire only, because the CLI is run by a person who
// has to paste it into their identity provider, and it is shown to them once. It is NOT on the MCP
// surface: lib/ai/mcp/identity/scim.ts declares its own outputs from the metadata schemas here and
// never from the issued one, and no MCP tool issues a credential.
//
// The bodies are only the wire's shape. Their values are checked by the console's own schemas
// (lib/validations/scim.ts), which the server actions run, so the CLI and the console refuse the
// same input with the same sentence.

import { z } from "zod";
import type { IssuedScimCredential } from "@/app/server/actions/scim";
import type {
	ScimBootstrap,
	ScimConnectionEventRow,
	ScimConnectionRow,
	ScimCredentialRow,
} from "@/lib/rpc/procedures/scim";
import { SCIM_AUTH_MODES } from "@/lib/db/schema/enterprise-identity";
import { SCIM_SCOPES } from "@/lib/validations/scim";

/** Whether the organization can use SCIM, whether the caller may manage it, and the URLs. */
export const scimStatusWire = z.object({
	/** Whether the organization's plan or licence includes SCIM provisioning. */
	entitled: z.boolean(),
	/** Whether this Alethia instance serves SCIM at all. */
	available: z.boolean(),
	/** Whether the caller may create, rotate, revoke and disconnect (`member:manage_members`). */
	can_manage: z.boolean(),
	/** The SCIM 2.0 base URL: Okta's "SCIM connector base URL", Entra's "Tenant URL". */
	base_url: z.string(),
	/** The OAuth 2.0 token endpoint of the client-credentials mode. */
	token_url: z.string(),
});

/** One credential of a connection. Never the token: only its metadata. */
export const scimCredentialWire = z.object({
	credential_id: z.string(),
	/** `active`, `expired`, `revoked` or `decommissioned`. */
	status: z.string(),
	/** Whether the identity provider can use it now: active and not past its expiry. */
	live: z.boolean(),
	scopes: z.array(z.string()),
	expires_at: z.string(),
	created_at: z.string(),
	last_used_at: z.string().nullable(),
	revoked_at: z.string().nullable(),
});

/** One SCIM connection with its credentials, newest first. Its id is also the OAuth client id. */
export const scimConnectionWire = z.object({
	connection_id: z.string(),
	/** What the admin called it; null for a connection made before names were stored. */
	name: z.string().nullable(),
	/** `bearer` or `oauth`: how its identity provider authenticates; null as `name`. */
	auth_mode: z.enum(SCIM_AUTH_MODES).nullable(),
	/** `active`, `decommissioning` or `decommissioned`. */
	status: z.string(),
	created_at: z.string(),
	/** Who connected it, by name or email; null when they are gone. */
	created_by_name: z.string().nullable(),
	/** How many active members its identity provider provisioned; they stay members on a disconnect. */
	provisioned_members: z.number().int(),
	decommissioned_at: z.string().nullable(),
	credentials: z.array(scimCredentialWire),
});

/** One event of a connection's audit record. */
export const scimConnectionEventWire = z.object({
	sequence: z.number().int(),
	type: z.string(),
	actor_id: z.string(),
	/** Who did it, by name or email; null when they are gone. */
	actor_name: z.string().nullable(),
	credential_id: z.string().nullable(),
	created_at: z.string(),
});

/** A credential the route has just issued, with its token. CLI only; shown to the person once. */
export const scimIssuedCredentialWire = z.object({
	connection_id: z.string(),
	/** The connection's name; null for one made before names were stored. */
	name: z.string().nullable(),
	/** `bearer` or `oauth`, which decides the values the identity provider is given; null as `name`. */
	auth_mode: z.enum(SCIM_AUTH_MODES).nullable(),
	credential_id: z.string(),
	expires_at: z.string(),
	scopes: z.array(z.string()),
	/** The bearer token, and the OAuth client secret. In this answer only. */
	token: z.string(),
	base_url: z.string(),
	token_url: z.string(),
});

/** GET /api/cli/scim result. */
export const cliScimStatusResponse = z.object({ scim: scimStatusWire });

/** GET /api/cli/scim/connections result. */
export const cliScimConnectionsResponse = z.object({ connections: z.array(scimConnectionWire) });

/** GET /api/cli/scim/connections/:id/events result. */
export const cliScimEventsResponse = z.object({ events: z.array(scimConnectionEventWire) });

/** POST /api/cli/scim/connections and POST …/connections/:id/credentials result. */
export const cliScimCredentialIssuedResponse = z.object({ credential: scimIssuedCredentialWire });

/** DELETE /api/cli/scim/connections/:id/credentials/:credentialId result. */
export const cliScimCredentialRevokedResponse = z.object({ revoked: z.literal(true) });

/** DELETE /api/cli/scim/connections/:id result. */
export const cliScimConnectionDecommissionedResponse = z.object({ decommissioned: z.literal(true) });

// ── the console's rows as the wire ─────────────────────────────────────────────────────────────
//
// One mapping per row type, shared by the routes and the MCP tools, so the CLI and an agent read the
// same metadata.

/** The bootstrap as the wire carries it. */
export function scimStatusWireOf(b: ScimBootstrap): z.input<typeof scimStatusWire> {
	return {
		entitled: b.scim,
		available: b.available,
		can_manage: b.canManage,
		base_url: b.endpoints.baseUrl,
		token_url: b.endpoints.tokenUrl,
	};
}

/** A credential row as the wire carries it. */
export function scimCredentialWireOf(c: ScimCredentialRow): z.input<typeof scimCredentialWire> {
	return {
		credential_id: c.credentialId,
		status: c.status,
		live: c.live,
		scopes: c.scopes,
		expires_at: c.expiresAt,
		created_at: c.createdAt,
		last_used_at: c.lastUsedAt,
		revoked_at: c.revokedAt,
	};
}

/** A connection row as the wire carries it. */
export function scimConnectionWireOf(c: ScimConnectionRow): z.input<typeof scimConnectionWire> {
	return {
		connection_id: c.connectionId,
		name: c.name,
		auth_mode: c.authMode,
		status: c.status,
		created_at: c.createdAt,
		created_by_name: c.createdByName,
		provisioned_members: c.provisionedMembers,
		decommissioned_at: c.decommissionedAt,
		credentials: c.credentials.map(scimCredentialWireOf),
	};
}

/** An event row as the wire carries it. */
export function scimEventWireOf(e: ScimConnectionEventRow): z.input<typeof scimConnectionEventWire> {
	return {
		sequence: e.sequence,
		type: e.type,
		actor_id: e.actorId,
		actor_name: e.actorName,
		credential_id: e.credentialId,
		created_at: e.createdAt,
	};
}

/** An issued credential as the CLI wire carries it, token included. Never handed to an agent. */
export function scimIssuedWireOf(c: IssuedScimCredential): z.input<typeof scimIssuedCredentialWire> {
	return {
		connection_id: c.connectionId,
		name: c.name,
		auth_mode: c.authMode,
		credential_id: c.credentialId,
		expires_at: c.expiresAt,
		scopes: c.scopes,
		token: c.token,
		base_url: c.endpoints.baseUrl,
		token_url: c.endpoints.tokenUrl,
	};
}

// ── request bodies ──────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/cli/scim/connections and POST …/connections/:id/credentials body: how many days the new
 * credential lives and its scopes. Either may be left out: a year, and all four scopes.
 */
export const scimCredentialBody = z.object({
	expires_in_days: z.number().int().optional(),
	scopes: z.array(z.enum(SCIM_SCOPES)).optional(),
});

/**
 * POST /api/cli/scim/connections body: the connection's name and auth mode, and its first
 * credential's lifetime and scopes. The name is required (`alethia scim connect --name`); the mode
 * defaults to a bearer token.
 */
export const scimConnectBody = scimCredentialBody.extend({
	name: z.string(),
	auth_mode: z.enum(SCIM_AUTH_MODES).optional(),
});

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const scimCliContract = {
	ScimStatusResponse: cliScimStatusResponse,
	ScimConnectionsResponse: cliScimConnectionsResponse,
	ScimEventsResponse: cliScimEventsResponse,
	ScimCredentialIssuedResponse: cliScimCredentialIssuedResponse,
	ScimCredentialRevokedResponse: cliScimCredentialRevokedResponse,
	ScimConnectionDecommissionedResponse: cliScimConnectionDecommissionedResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const scimCliFixtures: Record<keyof typeof scimCliContract, string> = {
	ScimStatusResponse: "scim_status.json",
	ScimConnectionsResponse: "scim_connections.json",
	ScimEventsResponse: "scim_events.json",
	ScimCredentialIssuedResponse: "scim_credential_issued.json",
	ScimCredentialRevokedResponse: "scim_credential_revoked.json",
	ScimConnectionDecommissionedResponse: "scim_connection_decommissioned.json",
};
