// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Reads over gifted plan time (#7984): what an organization has received, and the backlog of
// provider-side deferrals the billing side still owes.

import { and, asc, desc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { planCredit } from "@/lib/db/schema";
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

/** A credit row as its organization reads it. */
function toOrgView(row: PlanCredit, now: Date): OrgCreditView {
	return {
		id: row.id,
		source: row.source,
		plan: row.plan,
		applied: row.mode,
		startsAt: row.startsAt.toISOString(),
		endsAt: row.endsAt.toISOString(),
		phase: phaseOf(row, now),
		providerDeferral: row.providerDeferral,
	};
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
	const last = page.at(-1);
	return {
		credits: page.map((r) => toOrgView(r, now)),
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
