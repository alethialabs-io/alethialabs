// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// SCIM provisioning (EDN-E7): the organization's identity provider provisions and deprovisions its
// members, through `@better-auth/scim` 1.7.29.
//
// What this entry adds to the instance, when `SCIM_CREDENTIAL_HASH_SECRET` is set (./config; with it
// unset the module provides nothing at all and every SCIM path answers 404):
//
//   * the SCIM plugin and its companion (./plugin): the SCIM 2.0 service provider at
//     `/api/auth/scim/v2`, bearer and OAuth client-credentials authentication, the
//     minimal-attributes rule and the projection onto memberships;
//   * the just-in-time predicate (Q19): an organization with an active SCIM connection gets no
//     membership from a single sign-on alone;
//   * the credential expiry worker (./expiry): owners are emailed 30 and 7 days before a live
//     credential expires.
//
// Connections and credentials are managed by an organization's admin through core's server actions
// (apps/console/app/server/actions/scim.ts), which call the plugin's server-only endpoints.

import { sql } from "drizzle-orm";
import type { EnterpriseFeature, EnterpriseFeatureContext } from "../feature";
import { scimCredentialSecret } from "./config";
import { startExpiryWorker } from "./expiry";
import { scimCompanionPlugin, type ScimPluginDeps, scimProviderPlugin } from "./plugin";
import type { ScimQueryRunner } from "./rows";

/** Whether an organization has an active SCIM connection. */
export async function hasActiveScimConnection(db: ScimQueryRunner, organizationId: string): Promise<boolean> {
	const rows = await db.execute(sql`
		select 1 from scim_managed_connection
		 where provisioning_domain_id = ${organizationId} and status = 'active'
		 limit 1
	`);
	return rows.length > 0;
}

/** The plugins' dependencies, from the module context and the instance secret. */
function pluginDeps(ctx: EnterpriseFeatureContext, secret: string): ScimPluginDeps {
	return {
		db: ctx.core.db,
		members: ctx.core.members,
		identityGroups: ctx.identityGroups,
		scimEntitled: async (organizationId) => (await ctx.resolveEntitlements(organizationId)).scim === true,
		secret,
	};
}

/** This module's registry entry. */
export const feature: EnterpriseFeature = {
	id: "scim",
	built: true,
	authPlugins: (_core, ctx) => {
		const secret = scimCredentialSecret();
		if (secret === null) return [];
		const deps = pluginDeps(ctx, secret);
		// The companion comes AFTER the SCIM plugin: its onRequest must see the body the SCIM plugin
		// has canonicalised (./attributes).
		return [scimProviderPlugin(deps), scimCompanionPlugin(deps)];
	},
	jitAllowed: (ctx) => async (organizationId) => {
		if (scimCredentialSecret() === null) return true;
		return !(await hasActiveScimConnection(ctx.core.db, organizationId));
	},
	start: (ctx) => {
		if (scimCredentialSecret() === null) return () => {};
		return startExpiryWorker({ db: ctx.core.db, emailOrgOwners: ctx.core.emailOrgOwners });
	},
};
