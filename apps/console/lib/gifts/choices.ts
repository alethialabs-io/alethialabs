// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "Where should Pro go?" step of redeeming a gift or guest pass (#8003): the signed-in person's
// organizations, each with what redeeming would do there, and the person-level checks a guest pass
// makes before anyone reaches that step.
//
// THE OUTCOME IS THE SERVER'S OWN DECISION. Each row runs `decideCredit` (lib/gifts/decide.ts) — the
// pure function redemption itself runs under the row lock — over the org's billing row and its
// running gift or pass time, so the sentence beside an organization ("Replaces the guest pass from
// today…") is the decision redemption will make unless something changes in between. If it does,
// redemption decides again and the done screen reports what it actually did.
//
// READ ONLY. Nothing here locks, writes or spends; the person-level guest-pass checks run in a
// read-only transaction only because `anyOrgHasEverPaid` is written against a transaction.

import { and, desc, eq, gt, inArray } from "drizzle-orm";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { guestPassRedeemer, member, organization, organizationBilling, planCredit } from "@/lib/db/schema";
import { OWN_LAYER_MODES, type PlanCreditSource } from "@/lib/db/schema/plan-gifts";
import { personKey } from "./codes";
import { type CreditBillingRow, type CreditRequest, decideCredit, hasLivePlan, type RunningCredit } from "./decide";
import { anyOrgHasEverPaid, type RedeemRefusal } from "./redeem";

/** What an organization is on now, as its row in the chooser shows it. */
export type ChoicePlan = "hobby" | "pro" | "pro_trial" | "pro_gift" | "pro_guest_pass" | "enterprise";

/** Why an organization cannot take the code. Each is a disabled row with its reason. */
export type ChoiceBlock = "org_on_enterprise" | "org_pays_for_pro" | "org_has_gift" | "open_ended_plan" | "not_owner_or_admin";

/**
 * What redeeming would do to one organization. Dates are ISO strings. `renewal_deferred` is kept for
 * when the provider can defer a renewal; until then (`PROVIDER_DEFERRAL_AVAILABLE`, #8018) the decision
 * refuses a paid-Pro org as `org_pays_for_pro`, so no chooser row reaches it.
 */
export type ChoiceOutcome =
	| { kind: "granted"; startsAt: string; endsAt: string; replacesPass: boolean }
	| { kind: "extended"; startsAt: string; endsAt: string; after: "gift" | "guest_pass" | "pro" }
	| { kind: "renewal_deferred"; startsAt: string; endsAt: string }
	| { kind: "blocked"; reason: ChoiceBlock; until: string | null };

/** One organization in the chooser. */
export interface RedeemChoice {
	orgId: string;
	name: string;
	slug: string | null;
	plan: ChoicePlan;
	outcome: ChoiceOutcome;
}

/** The billing-row columns the chooser reads, keyed by organization. */
type BillingRow = CreditBillingRow & { organizationId: string };

/** The credit a redemption of this code would apply. */
export function creditFor(kind: "gift" | "pass", termDays: number, plan: CreditRequest["plan"]): CreditRequest {
	return { plan, termDays, seats: null, source: kind === "gift" ? "gift" : "guest_pass" };
}

/** What an organization is on now, read from its billing row and running gift or pass time. */
export function choicePlan(row: CreditBillingRow | null, running: RunningCredit | null, now: Date): ChoicePlan {
	if (!hasLivePlan(row, now)) return "hobby";
	if (row.plan === "enterprise") return "enterprise";
	if (running && running.endsAt.getTime() > now.getTime()) {
		return running.source === "gift" ? "pro_gift" : "pro_guest_pass";
	}
	return row.status === "trialing" ? "pro_trial" : "pro";
}

/**
 * What redeeming `credit` would do to an organization, for a person whose role there is `role`.
 * Owners and admins may redeem (app/server/actions/gifts.ts); anyone else sees a disabled row.
 */
export function choiceOutcome(
	row: CreditBillingRow | null,
	credit: CreditRequest,
	running: RunningCredit | null,
	mayRedeem: boolean,
	now: Date,
): ChoiceOutcome {
	if (!mayRedeem) return { kind: "blocked", reason: "not_owner_or_admin", until: null };
	const decision = decideCredit(row, credit, now, running);
	switch (decision.mode) {
		case "refused":
			return {
				kind: "blocked",
				reason: decision.reason,
				until: decision.reason === "org_has_gift" && running ? running.endsAt.toISOString() : null,
			};
		case "granted":
			return {
				kind: "granted",
				startsAt: decision.startsAt.toISOString(),
				endsAt: decision.endsAt.toISOString(),
				replacesPass: decision.replacesPass,
			};
		case "extended": {
			const after: "gift" | "guest_pass" | "pro" =
				running && running.endsAt.getTime() > now.getTime() ? running.source : "pro";
			return { kind: "extended", startsAt: decision.startsAt.toISOString(), endsAt: decision.endsAt.toISOString(), after };
		}
		case "renewal_deferred":
			return { kind: "renewal_deferred", startsAt: decision.startsAt.toISOString(), endsAt: decision.endsAt.toISOString() };
	}
}

/**
 * Each organization's running gift or pass time at `now`: the source holding its plan now, and when
 * the last of it ends — the same reading lib/gifts/apply.ts makes under the row lock.
 */
async function runningCredits(orgIds: string[], now: Date): Promise<Map<string, RunningCredit>> {
	const out = new Map<string, RunningCredit>();
	if (orgIds.length === 0) return out;
	const rows = await getServiceDb()
		.select({
			orgId: planCredit.organizationId,
			source: planCredit.source,
			startsAt: planCredit.startsAt,
			endsAt: planCredit.endsAt,
		})
		.from(planCredit)
		.where(
			and(
				inArray(planCredit.organizationId, orgIds),
				inArray(planCredit.mode, OWN_LAYER_MODES),
				gt(planCredit.endsAt, now),
			),
		)
		.orderBy(desc(planCredit.endsAt));
	const tails = new Map<string, Date>();
	const current = new Map<string, { source: PlanCreditSource; startsAt: Date }>();
	for (const r of rows) {
		if (!tails.has(r.orgId)) tails.set(r.orgId, r.endsAt);
		if (r.startsAt.getTime() > now.getTime()) continue;
		const seen = current.get(r.orgId);
		if (!seen || r.startsAt.getTime() > seen.startsAt.getTime()) current.set(r.orgId, { source: r.source, startsAt: r.startsAt });
	}
	for (const [orgId, c] of current) {
		const endsAt = tails.get(orgId);
		if (endsAt) out.set(orgId, { source: c.source, endsAt });
	}
	return out;
}

/**
 * The signed-in person's organizations (active memberships, the personal workspace excluded — it
 * cannot hold a plan), each with what redeeming `credit` would do there. Ordered by name.
 */
export async function readRedeemChoices(userId: string, credit: CreditRequest, now: Date = new Date()): Promise<RedeemChoice[]> {
	const db = getServiceDb();
	const orgs = await db
		.select({ orgId: organization.id, name: organization.name, slug: organization.slug, role: member.role })
		.from(member)
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.where(and(eq(member.userId, userId), eq(member.status, "active")))
		.orderBy(organization.name);
	const real = orgs.filter((o) => o.orgId !== userId);
	if (real.length === 0) return [];
	const ids = real.map((o) => o.orgId);
	const billingRows: BillingRow[] = await db
		.select({
			organizationId: organizationBilling.organizationId,
			plan: organizationBilling.plan,
			status: organizationBilling.status,
			billingProvider: organizationBilling.billingProvider,
			stripeSubscriptionId: organizationBilling.stripeSubscriptionId,
			paddleSubscriptionId: organizationBilling.paddleSubscriptionId,
			currentPeriodStart: organizationBilling.currentPeriodStart,
			currentPeriodEnd: organizationBilling.currentPeriodEnd,
		})
		.from(organizationBilling)
		.where(inArray(organizationBilling.organizationId, ids));
	const billing = new Map(billingRows.map((r) => [r.organizationId, r]));
	const running = await runningCredits(ids, now);
	return real.map((o) => {
		const row = billing.get(o.orgId) ?? null;
		const run = running.get(o.orgId) ?? null;
		const role = toPdpRole(o.role);
		return {
			orgId: o.orgId,
			name: o.name,
			slug: o.slug,
			plan: choicePlan(row, run, now),
			outcome: choiceOutcome(row, credit, run, role === "owner" || role === "admin", now),
		};
	});
}

/** The person-level guest-pass refusals, answered before the chooser. */
export type PassPersonRefusal = Extract<
	RedeemRefusal,
	"own_org_pass" | "email_unverified" | "person_has_paid" | "person_already_redeemed"
>;

/**
 * Whether the signed-in person may redeem a guest pass from `senderOrgId` at all — the checks
 * lib/gifts/redeem.ts makes about the PERSON rather than the organization, in the same order, so an
 * ineligible person is told before they choose an organization. Null when none refuses.
 */
export async function passPersonRefusal(
	who: { userId: string; email: string; emailVerified: boolean },
	senderOrgId: string,
): Promise<PassPersonRefusal | null> {
	const db = getServiceDb();
	const memberships = await db
		.select({ orgId: member.organizationId })
		.from(member)
		.where(eq(member.userId, who.userId));
	const orgIds = memberships.map((m) => m.orgId);
	if (orgIds.includes(senderOrgId)) return "own_org_pass";
	if (!who.emailVerified) return "email_unverified";
	if (await db.transaction((tx) => anyOrgHasEverPaid(tx, orgIds))) return "person_has_paid";
	const key = personKey(who.email, getAuthConfig().secret);
	if (key === null) return "email_unverified";
	const [claimed] = await db
		.select({ key: guestPassRedeemer.personKey })
		.from(guestPassRedeemer)
		.where(eq(guestPassRedeemer.personKey, key))
		.limit(1);
	return claimed ? "person_already_redeemed" : null;
}

