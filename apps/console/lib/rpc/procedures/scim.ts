// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { scimManagedConnection, scimManagedConnectionEvent, scimManagedCredential } from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";

// THE READS FOR SCIM provisioning (EDN-E7): connections, credentials and their events.
//
// The authorization is the SSO page's: `member:view`, asked quietly (no activity entry). Every
// predicate is the ADDRESSED org (`provisioning_domain_id = actor.orgId`: a connection's provisioning
// domain is always its organization's id, which app/server/actions/scim.ts sets and nothing else
// writes). No input names an org. A credential's token is never stored and never read; its digest
// is not selected.
//
// The `scim` entitlement is not a refusal of these reads, as for SSO: the page decides the plan
// gate on the server and renders the upsell, and an org whose plan lapsed still sees (and can
// revoke) what it has.

/** The plugin endpoint whose presence says SCIM is mounted on this instance. */
const SCIM_PROBE_ENDPOINT = "createSCIMManagedConnection";

/**
 * Whether this instance serves SCIM: the enterprise module mounted `@better-auth/scim`, which it
 * does only with `SCIM_CREDENTIAL_HASH_SECRET` set. False in the community edition.
 */
export function scimAvailable(): boolean {
	const endpoint: unknown = Reflect.get(auth.api, SCIM_PROBE_ENDPOINT);
	return typeof endpoint === "function";
}

/** The URLs an identity provider is configured with. */
export interface ScimEndpoints {
	/** The SCIM 2.0 base URL (Okta's "SCIM connector base URL", Entra's "Tenant URL"). */
	baseUrl: string;
	/** The OAuth 2.0 token endpoint for the client-credentials mode. */
	tokenUrl: string;
}

/** The SCIM URLs on this instance's public origin (the auth server's base URL). */
export function scimEndpoints(): ScimEndpoints {
	const origin = getAuthConfig().baseURL.replace(/\/+$/, "");
	return { baseUrl: `${origin}/api/auth/scim/v2`, tokenUrl: `${origin}/api/auth/scim/oauth/token` };
}

/** What the SCIM page needs before its list: the plan gate, the manage check and the URLs. */
export interface ScimBootstrap {
	/** The Enterprise `scim` entitlement. */
	scim: boolean;
	/** Whether this instance serves SCIM at all (its digest secret is set). */
	available: boolean;
	/** Non-throwing PDP check: whether the viewer may create, rotate and revoke. */
	canManage: boolean;
	endpoints: ScimEndpoints;
}

/** One credential of a connection, as the page shows it. Never the token. */
export interface ScimCredentialRow {
	/** The public credential id (`ba_scim_credential_…`). */
	credentialId: string;
	/** `active`, `expired`, `revoked` or `decommissioned`, as the plugin records it. */
	status: string;
	/** Whether the identity provider can use it now: active and not past its expiry. */
	live: boolean;
	scopes: string[];
	expiresAt: string;
	createdAt: string;
	lastUsedAt: string | null;
	revokedAt: string | null;
}

/** One SCIM connection of the addressed org, with its credentials (newest first). */
export interface ScimConnectionRow {
	/** The public connection id (`ba_scim_connection_…`); also the OAuth client id. */
	connectionId: string;
	/** `active`, `decommissioning` or `decommissioned`. */
	status: string;
	createdAt: string;
	decommissionedAt: string | null;
	credentials: ScimCredentialRow[];
}

/** One event of a connection's audit record. */
export interface ScimConnectionEventRow {
	sequence: number;
	type: string;
	actorId: string;
	credentialId: string | null;
	createdAt: string;
}

/** The most connections the list answers: an org has one per identity provider. */
const CONNECTION_CAP = 50;

/** The most events one read answers. */
const EVENT_CAP = 100;

/** The scopes a credential row stores (a JSON array of strings). */
function storedScopes(serialized: string): string[] {
	try {
		const parsed: unknown = JSON.parse(serialized);
		return Array.isArray(parsed) ? parsed.filter((scope): scope is string => typeof scope === "string") : [];
	} catch {
		return [];
	}
}

/** The SCIM page's bootstrap. `member:view`. */
export async function readScimBootstrap(): Promise<ScimBootstrap> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const decision = await getPdp().can(actor, "manage_members", { type: "member" });
	return {
		scim: getEntitlements(actor).scim,
		available: scimAvailable(),
		canManage: decision.allowed,
		endpoints: scimEndpoints(),
	};
}

/**
 * The addressed org's SCIM connections that are not decommissioned, each with its credentials,
 * oldest connection first (a stable order). `member:view`.
 */
export async function readScimConnections(): Promise<ScimConnectionRow[]> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const db = getServiceDb();
	const connections = await db
		.select({
			id: scimManagedConnection.id,
			connectionId: scimManagedConnection.connectionId,
			status: scimManagedConnection.status,
			createdAt: scimManagedConnection.createdAt,
			decommissionedAt: scimManagedConnection.decommissionedAt,
		})
		.from(scimManagedConnection)
		.where(
			and(
				eq(scimManagedConnection.provisioningDomainId, actor.orgId),
				ne(scimManagedConnection.status, "decommissioned"),
			),
		)
		.orderBy(scimManagedConnection.createdAt, scimManagedConnection.connectionId)
		.limit(CONNECTION_CAP);
	if (connections.length === 0) return [];

	const credentials = await db
		.select({
			connectionRecordId: scimManagedCredential.connectionRecordId,
			credentialId: scimManagedCredential.credentialId,
			status: scimManagedCredential.status,
			serializedScopes: scimManagedCredential.serializedScopes,
			expiresAt: scimManagedCredential.expiresAt,
			createdAt: scimManagedCredential.createdAt,
			lastUsedAt: scimManagedCredential.lastUsedAt,
			revokedAt: scimManagedCredential.revokedAt,
		})
		.from(scimManagedCredential)
		.where(
			inArray(
				scimManagedCredential.connectionRecordId,
				connections.map((connection) => connection.id),
			),
		)
		.orderBy(desc(scimManagedCredential.createdAt), scimManagedCredential.credentialId);

	const now = Date.now();
	return connections.map((connection) => ({
		connectionId: connection.connectionId,
		status: connection.status,
		createdAt: connection.createdAt.toISOString(),
		decommissionedAt: connection.decommissionedAt?.toISOString() ?? null,
		credentials: credentials
			.filter((credential) => credential.connectionRecordId === connection.id)
			.map((credential) => ({
				credentialId: credential.credentialId,
				status: credential.status,
				live: credential.status === "active" && credential.expiresAt.getTime() > now,
				scopes: storedScopes(credential.serializedScopes),
				expiresAt: credential.expiresAt.toISOString(),
				createdAt: credential.createdAt.toISOString(),
				lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
				revokedAt: credential.revokedAt?.toISOString() ?? null,
			})),
	}));
}

/**
 * The newest events of one of the addressed org's connections (created, credential issued, rotated,
 * revoked, decommissioned). An id of another org's connection answers as an unknown one: empty.
 * `member:view`.
 */
export async function readScimConnectionEvents(connectionId: string): Promise<ScimConnectionEventRow[]> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const rows = await getServiceDb()
		.select({
			sequence: scimManagedConnectionEvent.sequence,
			type: scimManagedConnectionEvent.type,
			actorId: scimManagedConnectionEvent.actorId,
			credentialId: scimManagedConnectionEvent.credentialId,
			createdAt: scimManagedConnectionEvent.createdAt,
		})
		.from(scimManagedConnectionEvent)
		.innerJoin(scimManagedConnection, eq(scimManagedConnection.id, scimManagedConnectionEvent.connectionRecordId))
		.where(
			and(
				eq(scimManagedConnection.connectionId, connectionId),
				eq(scimManagedConnection.provisioningDomainId, actor.orgId),
			),
		)
		.orderBy(desc(scimManagedConnectionEvent.sequence))
		.limit(EVENT_CAP);
	return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

/** The events read's input: one connection id of the addressed org. */
const eventsInput = z.object({ connectionId: z.string().min(1).max(255) });

/** The SCIM reads. Each answers `member:view`; a refusal is a typed FORBIDDEN. */
export const scimRouter = {
	bootstrap: query.handler(() => readScimBootstrap()),
	connections: query.handler(() => readScimConnections()),
	events: query.input(eventsInput).handler(({ input }) => readScimConnectionEvents(input.connectionId)),
};
