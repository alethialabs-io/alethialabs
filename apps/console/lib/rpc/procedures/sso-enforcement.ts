// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, eq } from "drizzle-orm";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { member, orgSignInPolicy, ssoProvider } from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";

// THE READS FOR enforced single sign-on (EDN-E5): the organization's sign-in policy for SSO, as the
// settings surface (EDN-E5-UI) and the CLI/MCP parity unit show it.
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`);
// every predicate is the actor's org. No input names an org.
//
// AUTHORIZATION. `member:view`, asked quietly, as the SSO page's reads are. Who may CHANGE the
// setting is answered as data (`canManage`): an ACTIVE OWNER of an organization that holds the
// `enforcedSso` entitlement. Without the entitlement — never bought, or a lapsed licence — the
// setting is read-only (`readOnly`), and an organization that enforced single sign-on keeps
// enforcing it (spec §8, Q20/Q36): the gate in ee/ never asks the entitlement.

/** Enforced single sign-on as one organization holds it. */
export interface SsoEnforcementState {
	/** Whether the organization holds the `enforcedSso` entitlement (Enterprise). */
	entitled: boolean;
	/** Whether members must sign in through one of the organization's verified providers. */
	enforced: boolean;
	/** True when the setting cannot be changed: no entitlement (never bought, or lapsed). */
	readOnly: boolean;
	/** Whether the caller may change it: an active owner, and the organization entitled. */
	canManage: boolean;
	/** Owners may always enter by email code; recorded and alerted. Not a setting at the beta. */
	ownerEmailCodeBypass: true;
	/** How many of the organization's providers have a verified domain. Switch-on needs one. */
	verifiedProviders: number;
	/** The verified domains, lowercased: the only addresses that can be invited while enforced. */
	verifiedDomains: string[];
}

/** Whether organization `orgId` enforces single sign-on (a missing policy row does not). */
export async function orgEnforcesSso(orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ enforced: orgSignInPolicy.sso_enforced })
		.from(orgSignInPolicy)
		.where(eq(orgSignInPolicy.org_id, orgId))
		.limit(1);
	return row?.enforced ?? false;
}

/** Whether `userId` is an ACTIVE owner of organization `orgId`, reading the role as the PDP does. */
export async function isActiveOrgOwner(userId: string, orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ role: member.role })
		.from(member)
		.where(and(eq(member.userId, userId), eq(member.organizationId, orgId), eq(member.status, "active")))
		.limit(1);
	return row !== undefined && toPdpRole(row.role) === "owner";
}

/** The verified domains of organization `orgId`'s providers, lowercased; a row may list several. */
export async function orgVerifiedDomains(orgId: string): Promise<{ providers: number; domains: string[] }> {
	const rows = await getServiceDb()
		.select({ domain: ssoProvider.domain })
		.from(ssoProvider)
		.where(and(eq(ssoProvider.organizationId, orgId), eq(ssoProvider.domainVerified, true)));
	const domains = new Set<string>();
	for (const row of rows) {
		for (const part of row.domain.split(",")) {
			const domain = part.trim().toLowerCase();
			if (domain) domains.add(domain);
		}
	}
	return { providers: rows.length, domains: [...domains].sort() };
}

/** The addressed organization's enforced single sign-on. `member:view`. */
export async function readSsoEnforcement(): Promise<SsoEnforcementState> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const entitled = getEntitlements(actor).enforcedSso;
	const [enforced, owner, verified] = await Promise.all([
		orgEnforcesSso(actor.orgId),
		isActiveOrgOwner(actor.userId, actor.orgId),
		orgVerifiedDomains(actor.orgId),
	]);
	return {
		entitled,
		enforced,
		readOnly: !entitled,
		canManage: entitled && owner,
		ownerEmailCodeBypass: true,
		verifiedProviders: verified.providers,
		verifiedDomains: verified.domains,
	};
}

/** The sso-enforcement read router. */
export const ssoEnforcementRouter = {
	state: query.handler(() => readSsoEnforcement()),
};
