// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, eq } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { account, member, orgSignInPolicy, ssoProvider, user } from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";
import { SSO_LOCKOUT_LIST_CAP, type SsoLockoutReason } from "@/lib/validations/sso-enforcement";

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
//
// WHO IT WOULD LOCK OUT (EDN-E5b, #8835) is answered only to a caller the PDP allows
// `member:manage_members` — the people who see the members page with its emails. Anyone else reads
// `wouldLockOut: null`: not an empty list, which would claim nobody is affected. Active members only (a
// suspended member has no access to lose), and never an owner: owners keep their email-code entry.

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
	/** Who enforcing would lock out; null unless the caller may manage members. */
	wouldLockOut: SsoLockout | null;
	/**
	 * When the policy row was last written, or null when the organization has none. The settings say
	 * "Turned on by … on …" from this and {@link updatedBy} while it is enforced (#8650 Q1).
	 */
	updatedAt: Date | null;
	/** Who last wrote the policy row; null with no row, or once that person's account is gone. */
	updatedBy: SsoPolicyAuthor | null;
}

/** The person who last changed the policy, as the settings name them. */
export interface SsoPolicyAuthor {
	/** Their display name; null when they never set one. */
	name: string | null;
	email: string;
}

/** How many of the locked-out members fall under each reason; the two add up to `count`. */
export type SsoLockoutByReason = Record<SsoLockoutReason, number>;

/** One member enforcing single sign-on would lock out. */
export interface SsoLockoutMember {
	userId: string;
	/** The member's display name; null when they never set one. */
	name: string | null;
	email: string;
	reason: SsoLockoutReason;
}

/** The members enforcing single sign-on would lock out: all of them counted, the first few named. */
export interface SsoLockout {
	/** How many active, non-owner members would be locked out. */
	count: number;
	/** That count split by reason, over every one of them, not only the named (#8650 Q3). */
	byReason: SsoLockoutByReason;
	/** The first {@link SSO_LOCKOUT_LIST_CAP} of them, ordered by name then email. */
	members: SsoLockoutMember[];
}

/** An active member as the lock-out read sees one. */
export interface LockoutCandidate {
	userId: string;
	name: string | null;
	email: string;
	role: string;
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

/** The domain of an email address, lowercased; empty when it has none. */
function domainOf(email: string): string {
	const at = email.lastIndexOf("@");
	return at < 0 ? "" : email.slice(at + 1).trim().toLowerCase();
}

/** Orders members by display name, then email, then id, so a capped list is stable. */
function byNameThenEmail(a: SsoLockoutMember, b: SsoLockoutMember): number {
	const fold = (v: string | null) => (v ?? "").toLowerCase();
	return (
		fold(a.name).localeCompare(fold(b.name), "en") ||
		fold(a.email).localeCompare(fold(b.email), "en") ||
		a.userId.localeCompare(b.userId, "en")
	);
}

/**
 * Who enforcing would lock out, from the active members, the verified domains and the members with
 * an account linked to a verified provider. A member whose email is outside every verified domain is
 * `outside_verified_domains`; one inside a domain but never linked is `no_sso_identity`. Owners are
 * never listed. Every one is counted; at most `cap` are named.
 */
export function lockoutOf(
	members: readonly LockoutCandidate[],
	domains: readonly string[],
	linked: ReadonlySet<string>,
	cap: number = SSO_LOCKOUT_LIST_CAP,
): SsoLockout {
	const verified = new Set(domains.map((d) => d.toLowerCase()));
	const out: SsoLockoutMember[] = [];
	const byReason: SsoLockoutByReason = { outside_verified_domains: 0, no_sso_identity: 0 };
	for (const m of members) {
		if (toPdpRole(m.role) === "owner") continue;
		const { userId, name, email } = m;
		if (!verified.has(domainOf(email))) out.push({ userId, name, email, reason: "outside_verified_domains" });
		else if (!linked.has(userId)) out.push({ userId, name, email, reason: "no_sso_identity" });
	}
	out.sort(byNameThenEmail);
	for (const m of out) byReason[m.reason] += 1;
	return { count: out.length, byReason, members: out.slice(0, cap) };
}

/** The policy row of organization `orgId`: whether it enforces, and who last changed it and when. */
async function readPolicyRow(
	orgId: string,
): Promise<{ enforced: boolean; updatedAt: Date | null; updatedBy: SsoPolicyAuthor | null }> {
	const db = getServiceDb();
	const [row] = await db
		.select({
			enforced: orgSignInPolicy.sso_enforced,
			updatedAt: orgSignInPolicy.updated_at,
			updatedById: orgSignInPolicy.updated_by,
		})
		.from(orgSignInPolicy)
		.where(eq(orgSignInPolicy.org_id, orgId))
		.limit(1);
	if (!row) return { enforced: false, updatedAt: null, updatedBy: null };
	// No foreign key: the person may be gone (enterprise-identity.ts), and is then named by nobody.
	const [author] = row.updatedById
		? await db
				.select({ name: user.name, email: user.email })
				.from(user)
				.where(eq(user.id, row.updatedById))
				.limit(1)
		: [];
	return {
		enforced: row.enforced,
		updatedAt: row.updatedAt,
		updatedBy: author ? { name: author.name?.trim() ? author.name : null, email: author.email } : null,
	};
}

/** Organization `orgId`'s ACTIVE members, with the name and email they would be listed under. */
async function activeMembers(orgId: string): Promise<LockoutCandidate[]> {
	return await getServiceDb()
		.select({ userId: member.userId, name: user.name, email: user.email, role: member.role })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
}

/** The users with an account linked to one of organization `orgId`'s verified providers. */
async function ssoLinkedUsers(orgId: string): Promise<Set<string>> {
	const rows = await getServiceDb()
		.select({ userId: account.userId })
		.from(account)
		.innerJoin(ssoProvider, eq(ssoProvider.providerId, account.providerId))
		.where(and(eq(ssoProvider.organizationId, orgId), eq(ssoProvider.domainVerified, true)));
	return new Set(rows.map((r) => r.userId));
}

/** Who enforcing single sign-on in organization `orgId` would lock out, given its verified domains. */
async function readLockout(orgId: string, domains: readonly string[]): Promise<SsoLockout> {
	const [members, linked] = await Promise.all([activeMembers(orgId), ssoLinkedUsers(orgId)]);
	return lockoutOf(members, domains, linked);
}

/**
 * The addressed organization's enforced single sign-on. `member:view`; who enforcing would lock out
 * only with `member:manage_members`.
 */
export async function readSsoEnforcement(): Promise<SsoEnforcementState> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const entitled = getEntitlements(actor).enforcedSso;
	const [policy, owner, verified, manages] = await Promise.all([
		readPolicyRow(actor.orgId),
		isActiveOrgOwner(actor.userId, actor.orgId),
		orgVerifiedDomains(actor.orgId),
		getPdp()
			.can(actor, "manage_members", { type: "member" })
			.then((d) => d.allowed),
	]);
	return {
		entitled,
		enforced: policy.enforced,
		readOnly: !entitled,
		canManage: entitled && owner,
		ownerEmailCodeBypass: true,
		verifiedProviders: verified.providers,
		verifiedDomains: verified.domains,
		wouldLockOut: manages ? await readLockout(actor.orgId, verified.domains) : null,
		updatedAt: policy.updatedAt,
		updatedBy: policy.updatedBy,
	};
}

/** The sso-enforcement read router. */
export const ssoEnforcementRouter = {
	state: query.handler(() => readSsoEnforcement()),
};
