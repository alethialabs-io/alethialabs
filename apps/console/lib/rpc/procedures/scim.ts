// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, count, desc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import {
	scimConnectionProfile,
	scimManagedConnection,
	scimManagedConnectionEvent,
	scimManagedCredential,
	scimUser,
	user,
} from "@/lib/db/schema";
import type { ScimAuthMode } from "@/lib/db/schema/enterprise-identity";
import { query } from "@/lib/rpc/base";
import { SCIM_CONNECTION_CAP, SCIM_CREDENTIAL_CAP, SCIM_EVENT_CAP } from "@/lib/validations/scim";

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
	/**
	 * What the admin called it (`scim_connection_profile`, #8652 Q1). Null for a connection made
	 * before names were stored: the page then shows its id.
	 */
	name: string | null;
	/** How its identity provider authenticates; null for a connection made before modes were stored. */
	authMode: ScimAuthMode | null;
	/** `active`, `decommissioning` or `decommissioned`. */
	status: string;
	createdAt: string;
	/** Who connected it, by name (or email), resolved here (#8652 Q5); null when they are gone. */
	createdByName: string | null;
	/**
	 * How many active members this connection's identity provider provisioned (its active SCIM users
	 * in this org), so Disconnect's confirm can say how many stay (#8652 Q11).
	 */
	provisionedMembers: number;
	decommissionedAt: string | null;
	credentials: ScimCredentialRow[];
}

/** One event of a connection's audit record. */
export interface ScimConnectionEventRow {
	sequence: number;
	type: string;
	actorId: string;
	/** Who did it, by name (or email), resolved here (#8652 Q5); null when they are gone. */
	actorName: string | null;
	credentialId: string | null;
	createdAt: string;
}

/** The scopes a credential row stores (a JSON array of strings). */
function storedScopes(serialized: string): string[] {
	try {
		const parsed: unknown = JSON.parse(serialized);
		return Array.isArray(parsed) ? parsed.filter((scope): scope is string => typeof scope === "string") : [];
	} catch {
		return [];
	}
}

/** A Better Auth user id: the shape the plugin's `actorId` / `createdBy` text holds for a person. */
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The display name of each of `ids` that is a user: their name, else their email. An id that is not
 * a user's (or a user since deleted) is absent, and the page says "A former member".
 */
async function userNames(ids: readonly string[]): Promise<Map<string, string>> {
	const wanted = [...new Set(ids.filter((id) => USER_ID.test(id)))];
	if (wanted.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ id: user.id, name: user.name, email: user.email })
		.from(user)
		.where(inArray(user.id, wanted));
	return new Map(rows.map((row) => [row.id, row.name?.trim() || row.email]));
}

/**
 * A connection's credentials as the read answers them (newest first): every live one, then the newest
 * of the rest, SCIM_CREDENTIAL_CAP in all. A live credential is never dropped for an older record.
 */
function capCredentials<T extends { status: string; expiresAt: Date }>(rows: readonly T[], now: number): T[] {
	const live = (row: T) => row.status === "active" && row.expiresAt.getTime() > now;
	const kept = new Set(rows.filter(live));
	for (const row of rows) {
		if (kept.size >= SCIM_CREDENTIAL_CAP) break;
		kept.add(row);
	}
	return rows.filter((row) => kept.has(row));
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
			createdBy: scimManagedConnection.createdBy,
			decommissionedAt: scimManagedConnection.decommissionedAt,
			name: scimConnectionProfile.name,
			authMode: scimConnectionProfile.auth_mode,
		})
		.from(scimManagedConnection)
		// The profile is the addressed org's own row for this connection, or none.
		.leftJoin(
			scimConnectionProfile,
			and(
				eq(scimConnectionProfile.connection_id, scimManagedConnection.connectionId),
				eq(scimConnectionProfile.org_id, actor.orgId),
			),
		)
		.where(
			and(
				eq(scimManagedConnection.provisioningDomainId, actor.orgId),
				ne(scimManagedConnection.status, "decommissioned"),
			),
		)
		.orderBy(scimManagedConnection.createdAt, scimManagedConnection.connectionId)
		.limit(SCIM_CONNECTION_CAP);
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

	// Each connection's active SCIM users in this org: the members its identity provider added.
	const provisioned = await db
		.select({ connectionId: scimUser.connectionId, members: count() })
		.from(scimUser)
		.where(
			and(
				eq(scimUser.provisioningDomainId, actor.orgId),
				eq(scimUser.active, true),
				inArray(
					scimUser.connectionId,
					connections.map((connection) => connection.connectionId),
				),
			),
		)
		.groupBy(scimUser.connectionId);
	const membersOf = new Map(provisioned.map((row) => [row.connectionId, row.members]));
	const names = await userNames(connections.map((connection) => connection.createdBy));

	const now = Date.now();
	return connections.map((connection) => ({
		connectionId: connection.connectionId,
		name: connection.name,
		authMode: connection.authMode,
		status: connection.status,
		createdAt: connection.createdAt.toISOString(),
		createdByName: names.get(connection.createdBy) ?? null,
		provisionedMembers: membersOf.get(connection.connectionId) ?? 0,
		decommissionedAt: connection.decommissionedAt?.toISOString() ?? null,
		credentials: capCredentials(credentials.filter((credential) => credential.connectionRecordId === connection.id), now)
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
		.limit(SCIM_EVENT_CAP);
	const names = await userNames(rows.map((row) => row.actorId));
	return rows.map((row) => ({ ...row, actorName: names.get(row.actorId) ?? null, createdAt: row.createdAt.toISOString() }));
}

/** The events read's input: one connection id of the addressed org. */
const eventsInput = z.object({ connectionId: z.string().min(1).max(255) });

/** The SCIM reads. Each answers `member:view`; a refusal is a typed FORBIDDEN. */
export const scimRouter = {
	bootstrap: query.handler(() => readScimBootstrap()),
	connections: query.handler(() => readScimConnections()),
	events: query.input(eventsInput).handler(({ input }) => readScimConnectionEvents(input.connectionId)),
};
