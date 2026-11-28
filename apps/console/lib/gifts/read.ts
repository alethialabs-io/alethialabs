// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Reads over gifted plan time (#7984): what an organization has received, and the backlog of
// provider-side deferrals the billing side still owes.

import { and, asc, desc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { organizationBilling, planCredit } from "@/lib/db/schema";
import type { GiftPlan, PlanCredit, PlanCreditMode, PlanCreditSource, ProviderDeferralState } from "@/lib/db/schema/plan-gifts";

/** A credit as the receiving organization reads it. Where a gift or pass came from is not part of it. */
export interface OrgCreditView {
	id: string;
	source: PlanCreditSource;
	plan: GiftPlan;
	applied: PlanCreditMode;
	startsAt: string;
	endsAt: string;
	/** Whether the credit's time is running now, still to come (a deferral), or over. */
	phase: "upcoming" | "running" | "ended";
	providerDeferral: ProviderDeferralState;
	/**
	 * Whether a paid Pro subscription has taken over this credit's time (#8019, "Keep Pro"): the org's
	 * row now carries a live plan subscription, first charged when the gifted time ends. A superseded
	 * credit no longer holds the plan, so the card shows the subscription and offers no Keep Pro.
	 * Only granted and extended credits can be superseded; a renewal deferral is on a paid org already.
	 */
	superseded: boolean;
}

/** The org's credit list filter. */
export const listCreditsInput = z.object({
	before: z.iso.datetime().optional(),
	limit: z.number().int().min(1).max(100).default(50),
});

/** Where a credit's window stands at `now`. */
function phaseOf(row: Pick<PlanCredit, "startsAt" | "endsAt">, now: Date): OrgCreditView["phase"] {
	if (row.endsAt.getTime() <= now.getTime()) return "ended";
	return row.startsAt.getTime() > now.getTime() ? "upcoming" : "running";
}

/** A credit row as its organization reads it; `kept` says whether the org has since kept Pro. */
function toOrgView(row: PlanCredit, now: Date, kept: boolean): OrgCreditView {
	return {
		id: row.id,
		source: row.source,
		plan: row.plan,
		applied: row.mode,
		startsAt: row.startsAt.toISOString(),
		endsAt: row.endsAt.toISOString(),
		phase: phaseOf(row, now),
		providerDeferral: row.providerDeferral,
		superseded: kept && row.mode !== "renewal_deferred",
	};
}

/**
 * Whether the org's billing row carries a plan subscription in a live state — the same test the
 * notice sweep uses to treat its gifted time as superseded (lib/gifts/notices.ts).
 */
async function hasLivePlanSubscription(orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({
			status: organizationBilling.status,
			stripe: organizationBilling.stripeSubscriptionId,
			paddle: organizationBilling.paddleSubscriptionId,
		})
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.limit(1);
	if (!row || (row.stripe === null && row.paddle === null)) return false;
	return row.status === "active" || row.status === "trialing" || row.status === "past_due";
}

/** The organization's credits, newest first, keyset-paged on `createdAt`. */
export async function listOrgCredits(
	orgId: string,
	input: z.output<typeof listCreditsInput>,
	now: Date = new Date(),
): Promise<{ credits: OrgCreditView[]; nextBefore: string | null }> {
	const filters = [eq(planCredit.organizationId, orgId)];
	if (input.before) filters.push(lt(planCredit.createdAt, new Date(input.before)));
	const rows = await getServiceDb()
		.select()
		.from(planCredit)
		.where(and(...filters))
		.orderBy(desc(planCredit.createdAt))
		.limit(input.limit + 1);
	const page = rows.slice(0, input.limit);
	const kept = page.length > 0 && (await hasLivePlanSubscription(orgId));
	const last = page.at(-1);
	return {
		credits: page.map((r) => toOrgView(r, now, kept)),
		nextBefore: rows.length > input.limit && last ? last.createdAt.toISOString() : null,
	};
}

/**
 * Credits whose provider-side renewal deferral is still owed (`provider_deferral = 'pending'`),
 * oldest first — the backlog the billing side drains once `deferProviderRenewal` can act.
 */
export async function pendingProviderDeferrals(limit = 100): Promise<PlanCredit[]> {
	return getServiceDb()
		.select()
		.from(planCredit)
		.where(eq(planCredit.providerDeferral, "pending"))
		.orderBy(asc(planCredit.createdAt))
		.limit(limit);
}
