// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The two Better Auth plugins SCIM mounts: `@better-auth/scim` 1.7.29 itself, configured for
// Alethia, and this module's companion plugin, registered after it.
//
// The SCIM plugin (editions identity spec §3.6, Q14, Q15):
//   * connections are the plugin's MANAGED catalogue, created at runtime by an organization's admin
//     (core's server action, through the plugin's server-only endpoints) with the provisioning
//     domain set to the organization's id; no connection is declared in code;
//   * credentials are digested under the instance secret, at most two live per connection;
//   * the OAuth client-credentials mode is the `authentication.verifyBearerToken` verifier (./oauth);
//   * identity resolution is ./identity; Entra's legacy Group schema marker is accepted;
//   * NO `projection`: membership follows the committed state, in the after-hook below
//     (./projection says why).
//
// The companion plugin:
//   * `onRequest` cuts every User mutation down to the minimal attributes (./attributes, F2);
//   * the before-hook refuses, with a 409 and a `detail`, a deactivation or deletion of an owner
//     (Q18), before the plugin writes anything, and records what the request changes;
//   * the after-hook projects each changed identity onto its membership once the plugin has
//     committed (./projection), and asks the group-mapping port to reconcile the people a group
//     change touched;
//   * a `user.update.before` database hook keeps SCIM from changing a person's email, ever, and
//     their name unless this is their only organization (Q16);
//   * the OAuth token endpoint, `POST /api/auth/scim/oauth/token` (./oauth).

import type { IdentityGroupsPort } from "@alethia/enterprise-api";
import { scim } from "@better-auth/scim";
import { createAuthEndpoint, createAuthMiddleware, isAPIError } from "better-auth/api";
import { sql } from "drizzle-orm";
import type { CoreContext } from "@/lib/enterprise";
import type { EnterpriseAuthPlugin } from "../feature";
import { isUserMutation, minimalUserBody } from "./attributes";
import { MAX_LIVE_CREDENTIALS, scimRefusal } from "./config";
import { resolveScimIdentity } from "./identity";
import { authenticatedConnectionId, issueAccessToken, readTokenRequest, SCIM_OAUTH_TOKEN_PATH, verifyAccessToken } from "./oauth";
import {
	isOwnerRole,
	membershipOf,
	nonPersonalMemberships,
	type ProjectionOutcome,
	projectScimIdentity,
} from "./projection";
import { isUuid, type ScimQueryRunner, str } from "./rows";

/** The companion plugin's id. */
export const SCIM_COMPANION_PLUGIN_ID = "alethia-scim";

/** The owner-immunity refusal (Q18), worded as the member lifecycle words it. */
export const OWNER_IMMUNE_DETAIL = "Owners are not changed by the identity provider. Change an owner in Alethia.";

/** What the plugins are built from. */
export interface ScimPluginDeps {
	db: CoreContext["db"];
	members: CoreContext["members"];
	identityGroups: IdentityGroupsPort;
	scimEntitled: (organizationId: string) => Promise<boolean>;
	/** The instance credential digest secret (./config). */
	secret: string;
}

/** What one SCIM request changes, recorded by the before-hook for the after-hook. */
type RequestStash =
	| { kind: "user"; organizationId: string; userId: string; singleMembership: boolean }
	| { kind: "group"; organizationId: string; userIds: string[] };

/**
 * Per-request records. Keyed by the request's auth context, a per-dispatch object that the
 * before-hooks, the endpoint and the after-hooks share and nothing outlives.
 */
const stashes = new WeakMap<object, RequestStash>();

/** The HTTP method of a hook context: the request's, else the endpoint call's. */
function methodOf(ctx: { request?: Request }): string {
	const fromCall: unknown = Reflect.get(ctx, "method");
	return (ctx.request?.method ?? (typeof fromCall === "string" ? fromCall : "")).toUpperCase();
}

/** A string route parameter of a hook context. */
function paramOf(ctx: object, name: string): string | null {
	const params: unknown = Reflect.get(ctx, "params");
	if (typeof params !== "object" || params === null) return null;
	const value: unknown = Reflect.get(params, name);
	return typeof value === "string" ? value : null;
}

/** Whether a SCIM boolean is false (Entra sends `"False"`). */
function isFalse(value: unknown): boolean {
	return value === false || (typeof value === "string" && value.trim().toLowerCase() === "false");
}

/** Whether a User request body turns the User inactive. */
export function deactivates(method: string, body: unknown): boolean {
	if (method === "DELETE") return true;
	if (typeof body !== "object" || body === null) return false;
	if (method === "PUT") return isFalse(Reflect.get(body, "active"));
	if (method !== "PATCH") return false;
	const operations: unknown = Reflect.get(body, "Operations");
	if (!Array.isArray(operations)) return false;
	return operations.some((operation: unknown) => {
		if (typeof operation !== "object" || operation === null) return false;
		const op: unknown = Reflect.get(operation, "op");
		if (typeof op === "string" && op.toLowerCase() === "remove") return false;
		const path: unknown = Reflect.get(operation, "path");
		const value: unknown = Reflect.get(operation, "value");
		if (typeof path === "string" && path.trim() !== "") return path.trim().toLowerCase() === "active" && isFalse(value);
		return typeof value === "object" && value !== null && isFalse(Reflect.get(value, "active"));
	});
}

/** The identity a SCIM User resource id names: its user, organization and connection. */
async function scimUserRow(
	db: ScimQueryRunner,
	scimUserId: string,
): Promise<{ userId: string; organizationId: string; connectionId: string } | null> {
	if (!isUuid(scimUserId)) return null;
	const rows = await db.execute(sql`
		select user_id::text as user_id, provisioning_domain_id, connection_id
		  from scim_user where id = ${scimUserId}::uuid limit 1
	`);
	const row: unknown = rows[0];
	if (row === undefined) return null;
	return {
		userId: str(row, "user_id", "scim user"),
		organizationId: str(row, "provisioning_domain_id", "scim user"),
		connectionId: str(row, "connection_id", "scim user"),
	};
}

/** A SCIM Group's organization and the users who are its members now. */
async function scimGroupMembers(
	db: ScimQueryRunner,
	scimGroupId: string,
): Promise<{ organizationId: string; userIds: string[] } | null> {
	if (!isUuid(scimGroupId)) return null;
	const groups = await db.execute(sql`
		select provisioning_domain_id from scim_group where id = ${scimGroupId}::uuid limit 1
	`);
	if (groups[0] === undefined) return null;
	const members = await db.execute(sql`
		select distinct su.user_id::text as user_id
		  from scim_group_member gm join scim_user su on su.id = gm.scim_user_id
		 where gm.group_id = ${scimGroupId}::uuid
	`);
	return {
		organizationId: str(groups[0], "provisioning_domain_id", "scim group"),
		userIds: members.map((row) => str(row, "user_id", "scim group member")),
	};
}

/** The `id` of a resource an endpoint returned, or null. */
function returnedId(returned: unknown): string | null {
	if (typeof returned !== "object" || returned === null) return null;
	const id: unknown = Reflect.get(returned, "id");
	return typeof id === "string" ? id : null;
}

/** Whether an endpoint's result is a refusal (nothing was committed). */
function refused(returned: unknown): boolean {
	return isAPIError(returned) || (returned instanceof Response && !returned.ok);
}

/** The `@better-auth/scim` plugin, configured for Alethia (see the file header). */
export function scimProviderPlugin(deps: ScimPluginDeps): EnterpriseAuthPlugin {
	return scim({
		connections: [],
		managedConnections: {
			credentialHashSecret: deps.secret,
			maxActiveCredentials: MAX_LIVE_CREDENTIALS,
		},
		authentication: {
			verifyBearerToken: async ({ token }) => verifyAccessToken(deps.db, deps.secret, token),
		},
		identity: {
			resolveUser: async ({ provisioningDomainId, resource }) =>
				resolveScimIdentity({ db: deps.db, scimEntitled: deps.scimEntitled }, provisioningDomainId, resource.primaryEmail),
		},
		compatibility: { microsoftEntra: { acceptLegacyGroupSchema: true } },
	});
}

/** Asks the group-mapping port to reconcile each person, logging (never throwing) a failure. */
async function reconcileGroupsOf(port: IdentityGroupsPort, organizationId: string, userIds: Iterable<string>): Promise<void> {
	for (const userId of new Set(userIds)) {
		try {
			const result = await port.reconcileGroups({ organizationId, userId });
			if (!result.ok) console.warn(`[scim] group reconcile refused for user ${userId} in org ${organizationId}: ${result.refusal.message}`);
		} catch (err) {
			console.error(`[scim] group reconcile failed for user ${userId} in org ${organizationId}`, err);
		}
	}
}

/** The projection outcomes after which the person's groups are reconciled (spec §5). */
const RECONCILE_AFTER: readonly ProjectionOutcome[] = ["provisioned", "reactivated", "unchanged"];

/** The companion plugin (see the file header). */
export function scimCompanionPlugin(deps: ScimPluginDeps): EnterpriseAuthPlugin {
	const projectionDeps = { db: deps.db, members: deps.members, scimEntitled: deps.scimEntitled };

	return {
		id: SCIM_COMPANION_PLUGIN_ID,

		init: () => ({
			options: {
				databaseHooks: {
					session: {
						delete: {
							// The plugin deletes every session of a person none of whose SCIM sources is active,
							// whatever else they belong to. Q17 says only when they have no other active
							// membership, and ./projection decides that once the plugin has committed. So the
							// plugin's own sweep is vetoed inside a SCIM request; returning false skips it.
							before: async (_session, context) => (context?.path?.startsWith("/scim/v2/") ? false : undefined),
						},
					},
					user: {
						update: {
							// SCIM never changes a person's email; it changes their name only when this
							// organization is their only one (Q16). An update field set to undefined is not
							// written by the adapter.
							before: async (_data, context) => {
								if (!context?.path?.startsWith("/scim/v2/Users")) return;
								const stash = stashes.get(context.context);
								const keepName = stash?.kind === "user" && stash.singleMembership;
								return {
									data: {
										email: undefined,
										emailVerified: undefined,
										...(keepName ? {} : { name: undefined }),
									},
								};
							},
						},
					},
				},
			},
		}),

		onRequest: async (request) => {
			const method = request.method.toUpperCase();
			if (!isUserMutation(method, new URL(request.url).pathname)) return;
			let body: unknown;
			try {
				body = JSON.parse(await request.clone().text());
			} catch {
				return; // the SCIM plugin answers malformed JSON itself
			}
			const headers = new Headers(request.headers);
			headers.delete("content-length");
			return {
				request: new Request(request.url, {
					method: request.method,
					headers,
					body: JSON.stringify(minimalUserBody(method, body)),
					signal: request.signal,
				}),
			};
		},

		endpoints: {
			scimOAuthToken: createAuthEndpoint(
				SCIM_OAUTH_TOKEN_PATH,
				{
					method: "POST",
					metadata: { allowedMediaTypes: ["application/x-www-form-urlencoded", "application/json"] },
				},
				async (ctx) => {
					const answer = await issueAccessToken(deps.db, deps.secret, readTokenRequest(ctx.body, ctx.headers));
					const headers = new Headers({
						"content-type": "application/json",
						"cache-control": "no-store",
						pragma: "no-cache",
					});
					if ("access_token" in answer) return new Response(JSON.stringify(answer), { status: 200, headers });
					const { status, ...error } = answer;
					if (status === 401) headers.set("www-authenticate", 'Basic realm="SCIM"');
					return new Response(JSON.stringify(error), { status, headers });
				},
			),
		},

		hooks: {
			before: [
				{
					matcher: (context) =>
						context.path === "/scim/v2/Users/:userId" || context.path === "/scim/v2/Groups/:groupId",
					handler: createAuthMiddleware(async (ctx) => {
						const method = methodOf(ctx);
						const isGroup = ctx.path === "/scim/v2/Groups/:groupId";
						const resourceId = paramOf(ctx, isGroup ? "groupId" : "userId") ?? "";
						const authorization = ctx.headers?.get("authorization") ?? ctx.request?.headers.get("authorization");
						// Every resource id is a UUID, and the table column is one: an id that is not would
						// reach Postgres as a cast error, a 500. To an authenticated caller it is simply not
						// found (Okta's conformance suite asks for exactly that); anyone else gets the
						// plugin's 401.
						if (!isUuid(resourceId)) {
							if ((await authenticatedConnectionId(deps.db, deps.secret, authorization)) !== null) {
								throw scimRefusal("NOT_FOUND", `Resource ${resourceId} not found`);
							}
							return;
						}
						if (method !== "PUT" && method !== "PATCH" && method !== "DELETE") return;
						if (isGroup) {
							const group = await scimGroupMembers(deps.db, resourceId);
							if (group) stashes.set(ctx.context, { kind: "group", ...group });
							return;
						}
						const identity = await scimUserRow(deps.db, resourceId);
						if (!identity) return;
						if (deactivates(method, ctx.body)) {
							const member = await membershipOf(deps.db, identity.organizationId, identity.userId);
							if (member && isOwnerRole(member.role)) {
								// Only a caller the plugin would admit for this connection learns that.
								const caller = await authenticatedConnectionId(deps.db, deps.secret, authorization);
								if (caller === identity.connectionId) throw scimRefusal("CONFLICT", OWNER_IMMUNE_DETAIL, "mutability");
							}
						}
						const memberships = await nonPersonalMemberships(deps.db, identity.userId, { activeOnly: false });
						stashes.set(ctx.context, {
							kind: "user",
							organizationId: identity.organizationId,
							userId: identity.userId,
							singleMembership: memberships <= 1,
						});
					}),
				},
			],
			after: [
				{
					matcher: (context) => context.path?.startsWith("/scim/v2/Users") === true || context.path?.startsWith("/scim/v2/Groups") === true,
					handler: createAuthMiddleware(async (ctx) => {
						const method = methodOf(ctx);
						if (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE") return;
						const returned: unknown = ctx.context.returned;
						const stash = stashes.get(ctx.context);
						stashes.delete(ctx.context);
						if (refused(returned)) return;
						try {
							if (ctx.path?.startsWith("/scim/v2/Users")) {
								const target =
									stash?.kind === "user"
										? stash
										: await scimUserRow(deps.db, returnedId(returned) ?? "");
								if (!target) return;
								const outcome = await projectScimIdentity(projectionDeps, target.organizationId, target.userId);
								if (RECONCILE_AFTER.includes(outcome)) {
									await reconcileGroupsOf(deps.identityGroups, target.organizationId, [target.userId]);
								}
								return;
							}
							const groupId = paramOf(ctx, "groupId") ?? returnedId(returned) ?? "";
							const now = method === "DELETE" ? null : await scimGroupMembers(deps.db, groupId);
							const organizationId = now?.organizationId ?? (stash?.kind === "group" ? stash.organizationId : null);
							if (organizationId === null) return;
							const before = stash?.kind === "group" ? stash.userIds : [];
							await reconcileGroupsOf(deps.identityGroups, organizationId, [...before, ...(now?.userIds ?? [])]);
						} catch (err) {
							// The plugin has committed; the identity provider's change stands. The membership
							// catches up on the provider's next push for this identity.
							console.error("[scim] could not project a committed SCIM change onto its membership", err);
						}
					}),
				},
			],
		},
	};
}
