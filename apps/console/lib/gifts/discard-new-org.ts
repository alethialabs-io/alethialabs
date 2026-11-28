// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Removing the organization the gift and guest-pass chooser has just created, when the redemption it
// was created for is then refused (#8080). Without this, a refused redemption left an empty Hobby
// organization behind, and each retry with a new name left another.
//
// IT REMOVES ONLY WHAT IS PROVABLY THE CHOOSER'S EMPTY ORGANIZATION. Every one of these must hold, read
// on the service connection just before the delete; any one failing leaves the organization alone:
//   · it was created within the last {@link DISCARD_WINDOW_MS} — the chooser removes it in the same
//     submit that created it, so an older organization is never this flow's;
//   · its only member is the person asking, as an active owner — no one else is in it;
//   · it has no invitations, no projects, no plan credit (a refused redemption rolls its credit back),
//     no payment or invoice record, and its billing row (if any) is Hobby with no subscription.
// The delete itself goes through better-auth's `/organization/delete`, which checks ownership again and
// runs the organization plugin's own hooks.

import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	invitation,
	invoice,
	member,
	organization,
	organizationBilling,
	paddleTransaction,
	planCredit,
	projects,
} from "@/lib/db/schema";
import { toPdpRole } from "@/lib/authz/org-access-control";

/** How long after its creation the chooser may still remove an organization. */
export const DISCARD_WINDOW_MS = 30 * 60_000;

/** Why an organization is left alone. */
export type DiscardBlock =
	| "not_found"
	| "too_old"
	| "not_sole_owner"
	| "has_invitations"
	| "has_projects"
	| "has_credits"
	| "has_billing";

/** What the decision reads about one organization. */
export interface OrgEmptinessFacts {
	createdAt: Date | null;
	members: readonly { userId: string; role: string; status: string }[];
	invitations: number;
	projects: number;
	credits: number;
	/** Payment and invoice records naming the organization. */
	payments: number;
	billing: { plan: string; stripeSubscriptionId: string | null; paddleSubscriptionId: string | null } | null;
}

/**
 * Whether `userId` may remove the organization `facts` describe, at `now` — null when it may, else
 * the first check that fails (see the header). Pure.
 */
export function discardBlock(facts: OrgEmptinessFacts, userId: string, now: Date): DiscardBlock | null {
	if (facts.createdAt === null) return "not_found";
	if (now.getTime() - facts.createdAt.getTime() > DISCARD_WINDOW_MS) return "too_old";
	const [only, ...others] = facts.members;
	if (!only || others.length > 0) return "not_sole_owner";
	if (only.userId !== userId || only.status !== "active" || toPdpRole(only.role) !== "owner") return "not_sole_owner";
	if (facts.invitations > 0) return "has_invitations";
	if (facts.projects > 0) return "has_projects";
	if (facts.credits > 0) return "has_credits";
	if (facts.payments > 0) return "has_billing";
	const billing = facts.billing;
	if (billing && (billing.plan !== "community" || billing.stripeSubscriptionId || billing.paddleSubscriptionId)) {
		return "has_billing";
	}
	return null;
}

/** Reads {@link OrgEmptinessFacts} for `orgId` on the service connection. */
export async function readOrgEmptiness(orgId: string): Promise<OrgEmptinessFacts> {
	const db = getServiceDb();
	const [org] = await db
		.select({ createdAt: organization.createdAt })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	const members = await db
		.select({ userId: member.userId, role: member.role, status: member.status })
		.from(member)
		.where(eq(member.organizationId, orgId))
		.limit(2);
	const invitations = await db
		.select({ id: invitation.id })
		.from(invitation)
		.where(eq(invitation.organizationId, orgId))
		.limit(1);
	const projectRows = await db.select({ id: projects.id }).from(projects).where(eq(projects.org_id, orgId)).limit(1);
	const credits = await db
		.select({ id: planCredit.id })
		.from(planCredit)
		.where(eq(planCredit.organizationId, orgId))
		.limit(1);
	const invoices = await db.select({ id: invoice.id }).from(invoice).where(eq(invoice.organizationId, orgId)).limit(1);
	const transactions = await db
		.select({ id: paddleTransaction.id })
		.from(paddleTransaction)
		.where(eq(paddleTransaction.organizationId, orgId))
		.limit(1);
	const [billing] = await db
		.select({
			plan: organizationBilling.plan,
			stripeSubscriptionId: organizationBilling.stripeSubscriptionId,
			paddleSubscriptionId: organizationBilling.paddleSubscriptionId,
		})
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.limit(1);
	return {
		createdAt: org?.createdAt ?? null,
		members,
		invitations: invitations.length,
		projects: projectRows.length,
		credits: credits.length,
		payments: invoices.length + transactions.length,
		billing: billing ?? null,
	};
}
