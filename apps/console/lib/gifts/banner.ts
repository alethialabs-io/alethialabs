// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shell's gift notice (#8004, gift-design SPEC §4): the banner while a gift or guest pass is
// running out, the banner after it ended, and the read-only strip for a member of an organization
// whose gift ended. Read on the server by the `[org]` layout, once per request.
//
// WHEN EACH SHOWS (ruling of 2026-11-28). A gift is announced from 7 days before its end, a guest
// pass from 3 (`ENDING_NOTICE_DAYS`, the same leads the emails use); within the last day the banner
// is the strong one and cannot be dismissed. After the end, the ended banner shows for 14 days.
// Only the plan time that HOLDS the org's plan counts: the org's billing row has no plan
// subscription and its period ends exactly where the last gift or pass credit ends. A paid
// subscription, a later grant or a trial past the credit's end is the org's own plan, and the
// gift's end is not news.
//
// THE READ-ONLY STRIP comes from the scope itself (`actor.readOnly`, lib/auth/scope.ts), the same
// flag the PDP refuses every write on, so the strip cannot say "read-only" about an org the server
// lets the person write to, or the reverse.

import { and, desc, eq, inArray } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { organization, organizationBilling, planCredit } from "@/lib/db/schema";
import { OWN_LAYER_MODES, type PlanCreditSource } from "@/lib/db/schema/plan-gifts";
import { DAY_MS, ENDING_NOTICE_DAYS } from "./constants";

/** How long after the end the ended banner shows, in days. */
export const ENDED_BANNER_DAYS = 14;

/** The notice the shell shows for an organization, or none. Dates are ISO strings. */
export type GiftNotice =
	| { kind: "ending"; source: PlanCreditSource; endsAt: string; strong: boolean; orgName: string; canKeep: boolean }
	| { kind: "ended"; source: PlanCreditSource; endedAt: string; orgName: string; canRestore: boolean }
	| { kind: "read_only"; orgName: string };

/** The org's last own-layer credit and its billing row, as the decision reads them. */
export interface NoticeFacts {
	/** The credit whose end is the furthest out (the end of the org's gifted time). */
	last: { source: PlanCreditSource; endsAt: Date } | null;
	/** The billing row's plan period end, and whether a plan subscription backs it. */
	row: { plan: string; currentPeriodEnd: Date | null; subscribed: boolean } | null;
}

/**
 * Which notice the facts call for at `now`, before who is looking is considered: an ending notice
 * inside its lead, an ended notice inside its window, or none.
 */
export function noticeFor(
	facts: NoticeFacts,
	now: Date,
): { kind: "ending"; source: PlanCreditSource; endsAt: Date; strong: boolean } | { kind: "ended"; source: PlanCreditSource; endsAt: Date } | null {
	const { last, row } = facts;
	if (!last || !row || row.subscribed) return null;
	const left = last.endsAt.getTime() - now.getTime();
	if (left > 0) {
		// Running: only while this credit is what holds the plan.
		if (!row.currentPeriodEnd || row.currentPeriodEnd.getTime() !== last.endsAt.getTime()) return null;
		const lead = ENDING_NOTICE_DAYS[last.source][0] * DAY_MS;
		if (left > lead) return null;
		return { kind: "ending", source: last.source, endsAt: last.endsAt, strong: left <= DAY_MS };
	}
	// Ended: the org is back on Hobby and nothing else has given it a plan since.
	if (row.plan !== "community" && row.currentPeriodEnd && row.currentPeriodEnd.getTime() > now.getTime()) return null;
	if (-left > ENDED_BANNER_DAYS * DAY_MS) return null;
	return { kind: "ended", source: last.source, endsAt: last.endsAt };
}

/** Reads the facts `noticeFor` decides on. */
async function readFacts(orgId: string): Promise<NoticeFacts> {
	const db = getServiceDb();
	const [last] = await db
		.select({ source: planCredit.source, endsAt: planCredit.endsAt })
		.from(planCredit)
		.where(and(eq(planCredit.organizationId, orgId), inArray(planCredit.mode, OWN_LAYER_MODES)))
		.orderBy(desc(planCredit.endsAt))
		.limit(1);
	const [row] = await db
		.select({
			plan: organizationBilling.plan,
			currentPeriodEnd: organizationBilling.currentPeriodEnd,
			stripeSubscriptionId: organizationBilling.stripeSubscriptionId,
			paddleSubscriptionId: organizationBilling.paddleSubscriptionId,
		})
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.limit(1);
	return {
		last: last ?? null,
		row: row
			? {
					plan: row.plan,
					currentPeriodEnd: row.currentPeriodEnd,
					subscribed: row.stripeSubscriptionId != null || row.paddleSubscriptionId != null,
				}
			: null,
	};
}

/**
 * The notice for the org `orgId`, for a viewer who is read-only there (`readOnly`) and who may or may
 * not manage its billing (`canManageBilling`). The personal workspace has none.
 */
export async function readGiftNotice(
	input: { orgId: string; userId: string; readOnly: boolean; canManageBilling: boolean },
	now: Date = new Date(),
): Promise<GiftNotice | null> {
	if (input.orgId === input.userId) return null;
	const [org] = await getServiceDb()
		.select({ name: organization.name })
		.from(organization)
		.where(eq(organization.id, input.orgId))
		.limit(1);
	if (!org) return null;
	if (input.readOnly) return { kind: "read_only", orgName: org.name };
	const notice = noticeFor(await readFacts(input.orgId), now);
	if (!notice) return null;
	if (notice.kind === "ending") {
		return {
			kind: "ending",
			source: notice.source,
			endsAt: notice.endsAt.toISOString(),
			strong: notice.strong,
			orgName: org.name,
			canKeep: input.canManageBilling,
		};
	}
	return {
		kind: "ended",
		source: notice.source,
		endedAt: notice.endsAt.toISOString(),
		orgName: org.name,
		canRestore: input.canManageBilling,
	};
}
