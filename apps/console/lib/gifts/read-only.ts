// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read-only gate for an organization whose gifted plan ended (#7984).
//
// WHAT EXISTED. When a plan lapses (a trial, an Early Access grant), the org's entitlements fall to
// Hobby's and the CREATION gates bite — no new invitations (`canOrgInvite`), no new teams
// (`canOrgCreateTeams`), Hobby's job and retention quotas — and nothing is deleted. Nothing made
// what was already there read-only: every existing member kept full write access to a Hobby org.
//
// WHAT THIS ADDS, for a gift's end and an Enterprise contract's end (#8083). Hobby is one person ("Single-tenant — just you", the plan
// catalog), so in an organization that held a plan through a gift or pass and has since fallen to
// Hobby — and whose row carries no plan subscription, so the gift was its last plan — everyone but
// the owner is over the limit. An Enterprise contract whose 30 days of grace ran out moves its org to
// Hobby under the same rules (ruling of 2026-11-28; lib/enterprise-plan/contract-end.ts): a contract
// activation that has `ended`, with no other activation scheduled or running for the org. They keep READ access to everything — nothing is
// removed — and lose every other verb. The owner, who is within Hobby's limit, keeps full access, and
// is the one who can subscribe to lift it. The moment the org holds a live plan again its
// entitlements carry `organizations` and the gate no longer applies.
//
// WHERE IT IS ENFORCED. `getActiveScope` (lib/auth/scope.ts) marks the actor `readOnly`, and the
// PDP wrapper every caller receives from `getPdp()` (lib/authz/scope-ceiling.ts `withScopeCeiling`)
// refuses any action whose required scope is not `read` for such an actor, and narrows
// `listAccessible` the same way. A path that writes without asking the PDP is not covered; the
// membership and team writes that bypass it are already refused for a Hobby org by the creation gates.

import { and, eq, gt, inArray, isNotNull, lte, or } from "drizzle-orm";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getServiceDb } from "@/lib/db";
import { enterpriseActivation, member, organizationBilling, planCredit } from "@/lib/db/schema";
import { OWN_LAYER_MODES } from "@/lib/db/schema/plan-gifts";


/** Whether a gift or pass held the org's plan and has ended, with none still running. */
async function giftLapsed(orgId: string, now: Date): Promise<boolean> {
	const db = getServiceDb();
	const ownLayer = inArray(planCredit.mode, OWN_LAYER_MODES);
	const [ended] = await db
		.select({ id: planCredit.id })
		.from(planCredit)
		.where(and(eq(planCredit.organizationId, orgId), ownLayer, lte(planCredit.endsAt, now)))
		.limit(1);
	if (!ended) return false;
	const [running] = await db
		.select({ id: planCredit.id })
		.from(planCredit)
		.where(and(eq(planCredit.organizationId, orgId), ownLayer, gt(planCredit.endsAt, now)))
		.limit(1);
	return running === undefined;
}

/** Whether an Enterprise contract held the org's plan and has ended, with no activation scheduled or running. */
async function contractLapsed(orgId: string): Promise<boolean> {
	const db = getServiceDb();
	const a = enterpriseActivation;
	const [ended] = await db
		.select({ id: a.id })
		.from(a)
		.where(and(eq(a.organizationId, orgId), eq(a.kind, "contract"), eq(a.state, "ended")))
		.limit(1);
	if (!ended) return false;
	const [running] = await db
		.select({ id: a.id })
		.from(a)
		.where(and(eq(a.organizationId, orgId), inArray(a.state, ["scheduled", "active"])))
		.limit(1);
	return running === undefined;
}

/**
 * Whether the organization `orgId` is one whose gifted plan, or Enterprise contract, ended with nothing
 * after it, and whose billing row carries no plan subscription. Who is looking does not matter here;
 * `isGiftLapsedReadOnly` adds that. Call only for an org whose entitlements resolved without
 * `organizations` (Hobby's).
 */
export async function isGiftLapsedOrg(orgId: string, now: Date = new Date()): Promise<boolean> {
	if (!(await giftLapsed(orgId, now)) && !(await contractLapsed(orgId))) return false;
	// A plan subscription id on the row means a paid plan came after the gift or contract: that lapse
	// is the ordinary one, and this gate stays out of it.
	const [subscribed] = await getServiceDb()
		.select({ id: organizationBilling.id })
		.from(organizationBilling)
		.where(
			and(
				eq(organizationBilling.organizationId, orgId),
				or(isNotNull(organizationBilling.stripeSubscriptionId), isNotNull(organizationBilling.paddleSubscriptionId)),
			),
		)
		.limit(1);
	return subscribed === undefined;
}

/**
 * Whether `userId` is read-only in `orgId` because its gifted plan, or its Enterprise contract, ended.
 * Call only for an org whose entitlements resolved without `organizations` (Hobby's); the caller decides that.
 */
export async function isGiftLapsedReadOnly(orgId: string, userId: string, now: Date = new Date()): Promise<boolean> {
	const [membership] = await getServiceDb()
		.select({ role: member.role })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	// Not a member: the PDP refuses them anyway. The owner is within Hobby's limit.
	if (!membership || toPdpRole(membership.role) === "owner") return false;
	return isGiftLapsedOrg(orgId, now);
}
