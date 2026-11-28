// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The test-organization operations (#7985): set or clear the flag, switch a flagged organization's
// plan, AI tier and usage preset, and read what the staff badge shows.
//
// WHO MAY CALL THESE is decided by the caller, not here: the internal platform routes
// (app/api/internal/platform/test-org/**, the provisioning bearer plus a verified staff identity)
// and the staff-only switcher (app/server/actions/test-org.ts, a verified staff session that is a
// member of the organization). Each passes the staff email it verified, and every operation is
// written to `platform_audit` with it — an attempt row before the act, a result row after.
//
// THE PLAN WRITE IS THE EARLY ACCESS GRANT'S. A switch calls `setOrgPlan` — the off-provider write
// behind `POST /api/internal/platform/set-plan` and the complimentary grant — so entitlements,
// limits, upsells and the plan-welcome email follow from the same row a real grant writes. No
// provider object is created, and an organization with a live paid subscription is refused, both
// when it is flagged and on every switch (it could have subscribed in between).

import "server-only";
import { withPlatformAudit } from "@repo/platform/audit";
import type { PlatformAuditInput } from "@repo/platform/types";
import { eq } from "drizzle-orm";
import { type AiTier, billingAiTier } from "@/lib/billing/ai-plan";
import { entitlementStatus, hasAiSubscription, hasPlanSubscription, isBillingActive } from "@/lib/billing/plan";
import { getOrgBilling } from "@/lib/billing/queries";
import { countBillableSeats } from "@/lib/billing/seats";
import { isLiveSubscriptionStatus } from "@/lib/billing/subscription-status";
import { getServiceDb } from "@/lib/db";
import { organization, platformAudit, testOrganization } from "@/lib/db/schema";
import type { BillingPlan } from "@/lib/db/schema/enums";
import type { OrganizationBilling } from "@/lib/db/schema/organization-billing";
import type { TestOrgUsagePreset } from "@/lib/db/schema/test-org";
import { setOrgPlan } from "@/lib/platform/provision";
import { emitUsageHint } from "@/lib/realtime/usage-hint";
import { type PhantomUsage, phantomUsageFor, presetSeats } from "./presets";

/** A refusal written for the staff member who asked: its message is safe to show them. */
export class TestOrgRefusal extends Error {}

/**
 * Which provider subscription on a billing row is live, or null when none is: the org plan's or the
 * standalone AI tier's, at Stripe or Paddle, by the one live-status set (lib/billing/
 * subscription-status.ts). A cancelled subscription whose id is still on the row is not live.
 */
export function liveProviderSubscription(
	row: Pick<
		OrganizationBilling,
		| "status"
		| "aiSubscriptionStatus"
		| "stripeSubscriptionId"
		| "paddleSubscriptionId"
		| "aiStripeSubscriptionId"
		| "aiPaddleSubscriptionId"
	> | null,
): "plan" | "ai" | null {
	if (!row) return null;
	if (hasPlanSubscription(row) && isLiveSubscriptionStatus(row.status)) return "plan";
	if (hasAiSubscription(row) && isLiveSubscriptionStatus(row.aiSubscriptionStatus)) return "ai";
	return null;
}

/** Refuses when the organization has a live paid subscription at any provider. */
async function refuseLiveSubscription(orgId: string): Promise<void> {
	const live = liveProviderSubscription(await getOrgBilling(orgId));
	if (live) {
		throw new TestOrgRefusal(
			live === "plan"
				? "This organization has a live paid plan subscription, so it cannot be a test organization."
				: "This organization has a live paid AI subscription, so it cannot be a test organization.",
		);
	}
}

/** Inserts one platform_audit row on the service connection. */
function writeAudit(row: typeof platformAudit.$inferInsert): Promise<unknown> {
	return getServiceDb().insert(platformAudit).values(row);
}

/** Whether the organization is flagged as a test organization. */
async function isTestOrg(orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ id: testOrganization.organizationId })
		.from(testOrganization)
		.where(eq(testOrganization.organizationId, orgId))
		.limit(1);
	return Boolean(row);
}

/** The organization's id for a slug, or null when no organization has it. */
export async function orgIdForSlug(slug: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.slug, slug.trim().toLowerCase()))
		.limit(1);
	return row?.id ?? null;
}

/** Who is acting, and why. */
export interface TestOrgActor {
	/** A verified platform staff email. */
	email: string;
	/** Recorded in platform_audit; required. */
	reason: string;
}

/**
 * Sets or clears the test-organization flag. Setting is refused while the organization has a live
 * paid subscription; setting an already-flagged organization changes nothing.
 *
 * CLEARING PUTS THE ORGANIZATION BACK ON HOBBY FIRST, so no open-ended free grant a switch wrote can
 * outlive the flag: in ONE transaction it writes Hobby (`community`, status `none`) with AI Free
 * through `setOrgPlan`, and deletes the row, which drops every phantom count (the `fresh` preset).
 * Either both happen or neither does. The one exception is an organization that has since taken a
 * live paid subscription: its billing row is that subscription's, maintained by the provider's
 * webhook, so it is left alone and only the flag and the phantom counts go — a reset there would
 * overwrite a paying customer's plan.
 */
export async function setTestOrgFlag(
	orgId: string,
	flag: boolean,
	actor: TestOrgActor,
): Promise<void> {
	const input: PlatformAuditInput = flag
		? { isTestOrg: true }
		: { isTestOrg: false, plan: "community", aiTier: "ai_free", usagePreset: "fresh" };
	await withPlatformAudit(
		writeAudit,
		{ actor: actor.email, action: flag ? "set_test_org" : "clear_test_org", orgId, reason: actor.reason, input },
		async () => {
			const [org] = await getServiceDb()
				.select({ id: organization.id })
				.from(organization)
				.where(eq(organization.id, orgId))
				.limit(1);
			if (!org) throw new TestOrgRefusal("Organization not found.");
			if (!flag) {
				await getServiceDb().transaction(async (tx) => {
					if (!liveProviderSubscription(await getOrgBilling(orgId, tx))) {
						await setOrgPlan(
							{
								orgId,
								plan: "community",
								status: "none",
								seats: null,
								periodEnd: null,
								ai: { tier: "ai_free", status: "none" },
							},
							tx,
						);
					}
					await tx.delete(testOrganization).where(eq(testOrganization.organizationId, orgId));
				});
				emitUsageHint(orgId);
				return;
			}
			await refuseLiveSubscription(orgId);
			await getServiceDb()
				.insert(testOrganization)
				.values({ organizationId: orgId, flaggedByEmail: actor.email })
				.onConflictDoNothing();
		},
	);
}

/** What a switch sets. */
export interface TestOrgSwitch {
	plan: BillingPlan;
	aiTier: AiTier;
	usage: TestOrgUsagePreset;
}

/** What a switch wrote. */
export interface TestOrgSwitchResult extends TestOrgSwitch {
	seats: number | null;
	phantom: PhantomUsage;
}

/**
 * Puts a test organization on a plan, an AI tier and a usage preset. Refused when the organization
 * is not flagged or has a live paid subscription. The plan and AI tier are written by `setOrgPlan`
 * as an open-ended off-provider grant (Hobby is written as `community` with status `none`, the state
 * a lapsed or reset organization is in, so no welcome email is sent for it); the preset's phantom
 * counts are written to the organization's test row.
 */
export async function switchTestOrg(
	orgId: string,
	target: TestOrgSwitch,
	actor: TestOrgActor,
): Promise<TestOrgSwitchResult> {
	const input: PlatformAuditInput = { plan: target.plan, aiTier: target.aiTier, usagePreset: target.usage };
	return withPlatformAudit(
		writeAudit,
		{ actor: actor.email, action: "switch_test_org", orgId, reason: actor.reason, input },
		async () => {
			if (!(await isTestOrg(orgId))) {
				throw new TestOrgRefusal("This organization is not a test organization.");
			}
			await refuseLiveSubscription(orgId);

			const seats = presetSeats(target.usage, target.plan, await countBillableSeats(orgId));
			await setOrgPlan({
				orgId,
				plan: target.plan,
				status: target.plan === "community" ? "none" : "active",
				seats,
				periodEnd: null,
				ai: { tier: target.aiTier, status: target.aiTier === "ai_free" ? "none" : "active" },
			});

			const phantom = phantomUsageFor(target.usage, target.plan, target.aiTier);
			await getServiceDb()
				.update(testOrganization)
				.set({
					usagePreset: target.usage,
					phantomRunnerMinutes: phantom.runnerMinutes,
					phantomDailyJobs: phantom.dailyJobs,
					phantomInflightJobs: phantom.inflightJobs,
					phantomAiSessionCredits: phantom.aiSessionCredits,
					phantomAiWeeklyCredits: phantom.aiWeeklyCredits,
					updatedAt: new Date(),
				})
				.where(eq(testOrganization.organizationId, orgId));
			// Open usage meters refetch, as they do after a real job or AI turn.
			emitUsageHint(orgId);
			return { ...target, seats, phantom };
		},
	);
}

/** What the staff badge and switcher show for a test organization. */
export interface TestOrgState {
	/** The plan the organization is effectively on (a lapsed or unpaid row reads as `community`). */
	plan: BillingPlan;
	aiTier: AiTier;
	usage: TestOrgUsagePreset;
}

/** The test organization's current state, or null when the organization is not flagged. */
export async function testOrgState(orgId: string): Promise<TestOrgState | null> {
	const [row] = await getServiceDb()
		.select({ usage: testOrganization.usagePreset })
		.from(testOrganization)
		.where(eq(testOrganization.organizationId, orgId))
		.limit(1);
	if (!row) return null;
	const billing = await getOrgBilling(orgId);
	const plan = billing && isBillingActive(entitlementStatus(billing)) ? billing.plan : "community";
	return {
		plan,
		aiTier: billing ? billingAiTier(billing) : "ai_free",
		usage: row.usage,
	};
}
