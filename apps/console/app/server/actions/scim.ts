"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SCIM connection and credential WRITES (EDN-E7, ADR 0005 D4). The page's reads are
// lib/rpc/procedures/scim.ts.
//
// Every mutation is a `defineAction` returning `ActionResult<T>`, gated on `member:manage_members`
// and the Enterprise `scim` entitlement here, then performed by `@better-auth/scim`'s SERVER-ONLY
// managed-connection endpoints (no HTTP route reaches them; only `auth.api` does). The enterprise
// module mounts the plugin only when the instance's `SCIM_CREDENTIAL_HASH_SECRET` is set; with no
// plugin, every mutation answers the plan refusal, as the community edition does.
//
// Tenancy: the provisioning domain is ALWAYS the addressed org's id (editions identity spec §3.6).
// The plugin scopes every connection read and write by it, so a connection id of another org is
// answered exactly as an unknown one is. Revocation of a credential and decommissioning of a
// connection are allowed without the entitlement, so an org whose plan lapsed can still shut off
// what it set up (Q20).
//
// Credentials (Q15): at most two live per connection (the plugin refuses a third), every one with an
// expiry (a year by default, at most a year), the token returned ONCE by the action that created it
// and stored only as a digest. The same credential is the OAuth client secret of the
// client-credentials mode, whose client id is the connection id.

import { randomUUID } from "node:crypto";
import { isAPIError } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { auth } from "@/lib/auth";
import { recordActivity } from "@/lib/authz/activity";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { scimConnectionProfile, scimManagedConnection } from "@/lib/db/schema";
import type { ScimAuthMode } from "@/lib/db/schema/enterprise-identity";
import { scimAvailable, type ScimEndpoints, scimEndpoints } from "@/lib/rpc/procedures/scim";
import {
	type CreateScimConnectionInput,
	createScimConnectionInput,
	type DecommissionScimConnectionInput,
	decommissionScimConnectionInput,
	type IssueScimCredentialInput,
	issueScimCredentialInput,
	type RevokeScimCredentialInput,
	revokeScimCredentialInput,
	SCIM_UNAVAILABLE,
	SCIM_UPSELL,
	scimTwoLiveRefusal,
} from "@/lib/validations/scim";
import { sentence } from "@/i18n/sentences";

/** The activity log's resource type for a SCIM connection. */
const ACTIVITY_RESOURCE = "scim_connection";

/** A credential the action just issued: shown once, never readable again. */
export interface IssuedScimCredential {
	connectionId: string;
	/** What the admin called the connection (#8652 Q1); null for one made before names were stored. */
	name: string | null;
	/** How its identity provider authenticates, which decides the values it is given; null as `name`. */
	authMode: ScimAuthMode | null;
	credentialId: string;
	expiresAt: string;
	scopes: string[];
	/** The bearer token, and the OAuth client secret. Shown once. */
	token: string;
	/** The URLs the identity provider is configured with. */
	endpoints: ScimEndpoints;
}

/** The plugin endpoints these actions call. */
type ScimEndpointName =
	| "createSCIMManagedConnection"
	| "rotateSCIMManagedCredential"
	| "revokeSCIMManagedCredential"
	| "decommissionSCIMManagedConnection";

/** What the plugin answers when it issues a credential. */
const issuedSchema = z.object({
	connection: z.object({ connectionId: z.string() }),
	credential: z.object({
		credentialId: z.string(),
		expiresAt: z.coerce.date(),
		scopes: z.array(z.string()),
	}),
	token: z.string(),
});

/**
 * The manager of the addressed org: PDP `manage_members`, an instance that serves SCIM, and, when
 * `entitled` is asked for, the `scim` entitlement.
 */
async function requireScimAdmin(entitled: boolean): Promise<Actor> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	if (!scimAvailable()) throw new ActionRefusal("entitlement", SCIM_UNAVAILABLE, "scim");
	if (entitled && !getEntitlements(actor).scim) throw new ActionRefusal("entitlement", SCIM_UPSELL, "scim");
	return actor;
}

/**
 * Calls one of the plugin's server-only endpoints. Its refusals (the third live credential, an
 * unknown connection) become action refusals with the plugin's sentence; anything else is thrown.
 */
async function callScim(endpoint: ScimEndpointName, body: Record<string, unknown>): Promise<unknown> {
	const call: unknown = Reflect.get(auth.api, endpoint);
	if (typeof call !== "function") throw new ActionRefusal("entitlement", SCIM_UNAVAILABLE, "scim");
	try {
		const result: unknown = await call({ body });
		return result;
	} catch (error) {
		if (isAPIError(error) && error.statusCode < 500) {
			if (error.statusCode === 404) throw new ActionRefusal("not-found", sentence("scimConnectionNotFound"));
			throw new ActionRefusal("conflict", error.message);
		}
		throw error;
	}
}

/** The row id of the addressed org's connection, for the activity log; null when there is none. */
async function connectionRowId(orgId: string, connectionId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ id: scimManagedConnection.id })
		.from(scimManagedConnection)
		.where(
			and(
				eq(scimManagedConnection.connectionId, connectionId),
				eq(scimManagedConnection.provisioningDomainId, orgId),
			),
		)
		.limit(1);
	return row?.id ?? null;
}

/** The addressed org's stored name and mode of a connection, or nulls when it has none. */
async function connectionProfile(
	orgId: string,
	connectionId: string,
): Promise<{ name: string | null; authMode: ScimAuthMode | null }> {
	const [row] = await getServiceDb()
		.select({ name: scimConnectionProfile.name, authMode: scimConnectionProfile.auth_mode })
		.from(scimConnectionProfile)
		.where(and(eq(scimConnectionProfile.connection_id, connectionId), eq(scimConnectionProfile.org_id, orgId)))
		.limit(1);
	return { name: row?.name ?? null, authMode: row?.authMode ?? null };
}

/** The expiry `days` from now. */
function expiryIn(days: number): Date {
	return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

/** A plugin answer that issued a credential, as the action answers it, for the connection's profile. */
function issued(
	result: unknown,
	profile: { name: string | null; authMode: ScimAuthMode | null },
): IssuedScimCredential {
	const parsed = issuedSchema.parse(result);
	return {
		connectionId: parsed.connection.connectionId,
		name: profile.name,
		authMode: profile.authMode,
		credentialId: parsed.credential.credentialId,
		expiresAt: parsed.credential.expiresAt.toISOString(),
		scopes: parsed.credential.scopes,
		token: parsed.token,
		endpoints: scimEndpoints(),
	};
}

/**
 * Connects an identity provider: a new SCIM connection for the addressed org, with its first
 * credential, and its name and auth mode stored beside it (`scim_connection_profile`, #8652 Q1).
 * The token is in this answer only.
 */
export async function createScimConnection(raw: CreateScimConnectionInput): Promise<ActionResult<IssuedScimCredential>> {
	return defineAction({
		input: createScimConnectionInput,
		run: async ({ input }) => {
			const actor = await requireScimAdmin(true);
			const result = issued(
				await callScim("createSCIMManagedConnection", {
					creationRequestId: randomUUID(),
					provisioningDomainId: actor.orgId,
					actorId: actor.userId,
					scopes: input.scopes,
					expiresAt: expiryIn(input.expiresInDays),
				}),
				{ name: input.name, authMode: input.authMode },
			);
			// The plugin has no name or mode of its own; the connection id it just minted keys ours.
			await getServiceDb()
				.insert(scimConnectionProfile)
				.values({ connection_id: result.connectionId, org_id: actor.orgId, name: input.name, auth_mode: input.authMode });
			recordActivity(
				actor,
				"create",
				{ type: ACTIVITY_RESOURCE, id: await connectionRowId(actor.orgId, result.connectionId) },
				{ resourceName: input.name },
			);
			return result;
		},
	})(raw);
}

/**
 * Issues another credential for a connection, for rotation: the identity provider is given the new
 * one, then the old one is revoked. A connection already holding two live credentials is refused.
 */
export async function issueScimCredential(raw: IssueScimCredentialInput): Promise<ActionResult<IssuedScimCredential>> {
	return defineAction({
		input: issueScimCredentialInput,
		run: async ({ input }) => {
			const actor = await requireScimAdmin(true);
			const profile = await connectionProfile(actor.orgId, input.connectionId);
			let answer: unknown;
			try {
				answer = await callScim("rotateSCIMManagedCredential", {
					connectionId: input.connectionId,
					provisioningDomainId: actor.orgId,
					actorId: actor.userId,
					scopes: input.scopes,
					expiresAt: expiryIn(input.expiresInDays),
				});
			} catch (error) {
				// The plugin's only conflict here is a third live credential: said in the console's words.
				if (error instanceof ActionRefusal && error.kind === "conflict") {
					throw new ActionRefusal("conflict", scimTwoLiveRefusal(profile.name ?? "This connection"));
				}
				throw error;
			}
			const result = issued(answer, profile);
			recordActivity(
				actor,
				"rotate",
				{ type: ACTIVITY_RESOURCE, id: await connectionRowId(actor.orgId, input.connectionId) },
				{ resourceName: input.connectionId, reason: `Issued credential ${result.credentialId}` },
			);
			return result;
		},
	})(raw);
}

/** Revokes one credential of a connection, at once: bearer use and every OAuth token issued from it. */
export async function revokeScimCredential(raw: RevokeScimCredentialInput): Promise<ActionResult<{ revoked: true }>> {
	return defineAction({
		input: revokeScimCredentialInput,
		run: async ({ input }) => {
			const actor = await requireScimAdmin(false);
			await callScim("revokeSCIMManagedCredential", {
				connectionId: input.connectionId,
				provisioningDomainId: actor.orgId,
				credentialId: input.credentialId,
				actorId: actor.userId,
			});
			recordActivity(
				actor,
				"revoke",
				{ type: ACTIVITY_RESOURCE, id: await connectionRowId(actor.orgId, input.connectionId) },
				{ resourceName: input.connectionId, reason: `Revoked credential ${input.credentialId}` },
			);
			return { revoked: true as const };
		},
	})(raw);
}

/**
 * Disconnects an identity provider: the connection and all its credentials stop working. Members it
 * provisioned stay members, managed by hand from then on.
 */
export async function decommissionScimConnection(
	raw: DecommissionScimConnectionInput,
): Promise<ActionResult<{ decommissioned: true }>> {
	return defineAction({
		input: decommissionScimConnectionInput,
		run: async ({ input }) => {
			const actor = await requireScimAdmin(false);
			await callScim("decommissionSCIMManagedConnection", {
				connectionId: input.connectionId,
				provisioningDomainId: actor.orgId,
				actorId: actor.userId,
			});
			recordActivity(
				actor,
				"delete",
				{ type: ACTIVITY_RESOURCE, id: await connectionRowId(actor.orgId, input.connectionId) },
				{ resourceName: input.connectionId },
			);
			return { decommissioned: true as const };
		},
	})(raw);
}
