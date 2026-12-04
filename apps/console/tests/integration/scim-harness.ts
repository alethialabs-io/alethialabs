// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared by the SCIM integration files (EDN-E7): a Better Auth instance carrying the ENTERPRISE
// module's own SCIM plugins (the real `@better-auth/scim` 1.7.29 and the module's companion), on the
// real drizzle adapter with native transactions, against real Postgres; and the fixtures every file
// seeds and removes.
//
// A dedicated instance, not the app's `auth`: the app instance's `nextCookies` plugin reaches for
// `next/headers`, which has no request scope under vitest (auth-rate-limit.test.ts says the same).
// The adapter is configured as lib/auth/index.ts configures it — `transaction: true`, uuid ids — and
// the plugins are exactly the ones `register(core)` returned, so what is exercised is the
// projection, the identity rules and the attribute rule as production mounts them.
//
// REQUIRES `ee/dist/index.js` and these variables before any import (each file sets them in
// `vi.hoisted`): ALETHIA_EDITION=enterprise, SCIM_CREDENTIAL_HASH_SECRET, and
// ALETHIA_LICENSE_ACTIVE=true (the development licence switch, so the organization holds `scim`).

import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { inArray, like, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	account,
	authzActivityLog,
	grants,
	member,
	organization,
	scimConnectionBinding,
	scimGroup,
	scimGroupMember,
	scimIdentityTombstone,
	scimManagedConnection,
	scimManagedConnectionEvent,
	scimManagedCredential,
	scimProjectionGrant,
	scimSubject,
	scimUser,
	session,
	ssoProvider,
	user,
	verification,
} from "@/lib/db/schema";
import { getEnterprise } from "@/lib/enterprise";
import { purgeAuthzActivityLog } from "./db";

export const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
export const SCIM_MEDIA_TYPE = "application/scim+json";
export const ALL_SCOPES = ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"];

const BASE_URL = "http://localhost:3000";

/** The variables a SCIM integration file sets before its first import. */
export const SCIM_TEST_ENV = {
	ALETHIA_EDITION: "enterprise",
	ALETHIA_LICENSE_ACTIVE: "true",
	SCIM_CREDENTIAL_HASH_SECRET: "it-scim-credential-hash-secret-0123456789abcdef",
} as const;

/** A Better Auth instance with the enterprise module's SCIM plugins (see the file header). */
export function scimTestAuth() {
	const plugins = (getEnterprise()?.authPlugins ?? []).filter(
		(plugin) => plugin.id === "scim" || plugin.id === "alethia-scim",
	);
	if (plugins.length !== 2) {
		throw new Error(`expected the scim plugin and its companion from the enterprise module, got ${plugins.length}`);
	}
	return betterAuth({
		secret: "it-scim-better-auth-secret-0123456789abcdef",
		baseURL: BASE_URL,
		database: drizzleAdapter(getServiceDb(), {
			provider: "pg",
			transaction: true,
			schema: {
				user,
				session,
				account,
				verification,
				scimConnectionBinding,
				scimGroup,
				scimGroupMember,
				scimIdentityTombstone,
				scimManagedConnection,
				scimManagedConnectionEvent,
				scimManagedCredential,
				scimProjectionGrant,
				scimSubject,
				scimUser,
			},
		}),
		advanced: { database: { generateId: "uuid" } },
		emailAndPassword: { enabled: false },
		rateLimit: { enabled: false },
		plugins,
	});
}

export type ScimTestAuth = ReturnType<typeof scimTestAuth>;

/** Calls one of the plugin's server-only endpoints by name (they are not in the instance's type). */
export async function callServerEndpoint(auth: ScimTestAuth, name: string, body: Record<string, unknown>): Promise<unknown> {
	const endpoint: unknown = Reflect.get(auth.api, name);
	if (typeof endpoint !== "function") throw new Error(`the SCIM plugin has no ${name} endpoint`);
	const result: unknown = await endpoint({ body });
	return result;
}

/** A string member of an unknown value, or throws. */
export function field(value: unknown, ...path: string[]): string {
	let current: unknown = value;
	for (const key of path) {
		current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
	}
	if (typeof current !== "string") throw new Error(`no string at ${path.join(".")} in ${JSON.stringify(value)}`);
	return current;
}

/** A managed connection for `orgId` with one credential: its id, credential id and token. */
export async function createConnection(
	auth: ScimTestAuth,
	orgId: string,
	actorId: string,
	scopes: string[] = ALL_SCOPES,
): Promise<{ connectionId: string; credentialId: string; token: string }> {
	const created = await callServerEndpoint(auth, "createSCIMManagedConnection", {
		creationRequestId: randomUUID(),
		provisioningDomainId: orgId,
		actorId,
		scopes,
		expiresAt: new Date(Date.now() + 365 * 86_400_000),
	});
	return {
		connectionId: field(created, "connection", "connectionId"),
		credentialId: field(created, "credential", "credentialId"),
		token: field(created, "token"),
	};
}

/** One SCIM request through the auth handler, as an identity provider sends it. */
export async function scimRequest(
	auth: ScimTestAuth,
	token: string,
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
	path: string,
	body?: unknown,
	authorization = `Bearer ${token}`,
): Promise<Response> {
	const headers = new Headers({ accept: SCIM_MEDIA_TYPE, authorization });
	if (body !== undefined) headers.set("content-type", SCIM_MEDIA_TYPE);
	return auth.handler(
		new Request(`${BASE_URL}/api/auth/scim/v2${path}`, {
			method,
			headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);
}

/** A response's JSON body as an unknown value (read once). */
export async function json(response: Response): Promise<unknown> {
	const text = await response.text();
	return text === "" ? null : JSON.parse(text);
}

/** The fixtures one file owns: its organizations, people and verified domain. */
export interface ScimFixture {
	run: string;
	/** The verified single sign-on domain of `orgId`. */
	domain: string;
	orgId: string;
	/** A second organization, for the "other membership" rules. */
	otherOrgId: string;
	/** The owner of `orgId`, whose address is in the verified domain. */
	ownerId: string;
	ownerEmail: string;
}

/** Seeds a fixture: two organizations, an owner, and a verified provider for the first. */
export async function seedScimFixture(prefix: string): Promise<ScimFixture> {
	const run = randomUUID().slice(0, 8);
	const fixture: ScimFixture = {
		run,
		domain: `${prefix}-${run}.example.test`,
		orgId: randomUUID(),
		otherOrgId: randomUUID(),
		ownerId: randomUUID(),
		ownerEmail: "",
	};
	fixture.ownerEmail = `owner@${fixture.domain}`;
	const db = getServiceDb();
	await db.insert(user).values({ id: fixture.ownerId, email: fixture.ownerEmail, name: "Owner" });
	await db.insert(organization).values([
		{ id: fixture.orgId, name: `it-${prefix}-${run}` },
		{ id: fixture.otherOrgId, name: `it-${prefix}-other-${run}` },
	]);
	await db.insert(member).values({ organizationId: fixture.orgId, userId: fixture.ownerId, role: "owner" });
	await db.insert(ssoProvider).values({
		issuer: `https://idp-${run}.example.test`,
		domain: fixture.domain,
		providerId: `it-${prefix}-${run}`,
		userId: fixture.ownerId,
		organizationId: fixture.orgId,
		domainVerified: true,
	});
	return fixture;
}

/** Removes everything a fixture's run wrote, the SCIM plugin's rows included. */
export async function removeScimFixture(fixture: ScimFixture): Promise<void> {
	const db = getServiceDb();
	const orgs = [fixture.orgId, fixture.otherOrgId];
	const people = await db
		.select({ id: user.id })
		.from(user)
		.where(like(user.email, `%@${fixture.domain}`));
	const userIds = [fixture.ownerId, ...people.map((row) => row.id)];
	await db.execute(sql`
		delete from scim_group_member where group_id in (select id from scim_group where provisioning_domain_id = ${fixture.orgId})
	`);
	await db.delete(scimGroup).where(inArray(scimGroup.provisioningDomainId, orgs));
	await db.delete(scimProjectionGrant).where(inArray(scimProjectionGrant.provisioningDomainId, orgs));
	await db.delete(scimUser).where(inArray(scimUser.provisioningDomainId, orgs));
	await db.delete(scimIdentityTombstone).where(inArray(scimIdentityTombstone.provisioningDomainId, orgs));
	await db.delete(scimSubject).where(inArray(scimSubject.userId, userIds));
	await db.delete(scimConnectionBinding).where(inArray(scimConnectionBinding.provisioningDomainId, orgs));
	await db.delete(scimManagedConnection).where(inArray(scimManagedConnection.provisioningDomainId, orgs));
	await db.delete(grants).where(inArray(grants.org_id, orgs));
	await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, orgs));
	await db.delete(member).where(inArray(member.organizationId, orgs));
	await db.delete(ssoProvider).where(inArray(ssoProvider.organizationId, orgs));
	await db.delete(organization).where(inArray(organization.id, orgs));
	await db.delete(user).where(inArray(user.id, userIds));
}
