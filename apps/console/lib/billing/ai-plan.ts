// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The AI-tier ladder — the source of truth for the STANDALONE AI product (repo-scanner
// + agent + Ask AI). AI is metered SEPARATELY from the org plan (Hobby/Pro/Enterprise):
// every org gets a usable free session/weekly allowance (`ai_free`), and `ai_plus`/`ai_max`
// are their own Stripe subscription (separate price IDs) that raise the caps + upgrade the
// advisor model. Credit packs (lib/billing/ai-credits.ts) stack on top of paid tiers.
//
// All AI spends **AI credits** from one budget. A credit is a slice of real cost-of-serve
// ($0.001 each — see ai-credits.ts), NOT a message: a metered chat turn settles its actual
// token cost, so the caps are a true $ ceiling, not a message count. Two INDEPENDENT windows
// scaled by the tier, Anthropic-style: a rolling **5-hour session** cap (weekly ÷ 4, so a
// saturated day can legitimately exhaust the week) and a fixed epoch-aligned **weekly** cap
// (the real governor). Burn freely until empty, then wait for the window, upgrade, or buy
// top-up credits (NO silent overage). These allowances are final (maintainer-approved) —
// tune here.
//
// Pure data + a thin DB read (resolveAiTier). NOT marked `server-only` so the schema can
// type-import `AiTier`; the client display copy lives in @repo/plan-catalog, so client
// components never need to import this module.

import { currentAiCatalogVersion } from "@repo/plan-catalog";
import {
	type AiSubscriptionIds,
	hasAiSubscription,
	isBillingActive,
	isManualGrantExpired,
	type PlanSubscriptionIds,
} from "@/lib/billing/plan";
import { getOrgBilling } from "@/lib/billing/queries";
import type { Tx } from "@/lib/db";
import type { BillingStatus } from "@/lib/db/schema/enums";

/** An org's standalone AI subscription tier. `ai_free` is the implicit default. */
export type AiTier = "ai_free" | "ai_plus" | "ai_max";

/** Which advisor (planning/review) model a tier unlocks. `none` = executor-only. */
export type AiAdvisor = "none" | "sonnet" | "opus";

/**
 * The rolling session window (Anthropic-style): the session cap governs usage in the
 * trailing 5 hours; there is no shared reset — capacity frees as usage ages out.
 */
export const AI_SESSION_WINDOW_MS = 5 * 3_600_000;

/**
 * Session cap as a fraction of the weekly cap. ÷4 means ~4.8 fully-burnt sessions fit in
 * 24 hours — a saturated day CAN exhaust the week (deliberate; weekly is the governor).
 */
export const SESSION_FRACTION_OF_WEEK = 1 / 4;

/** What one AI tier grants: whether AI is on, its advisor model, and its credit caps. */
export interface AiTierSpec {
	/** AI usable at all on this tier (always true today; future-proofs a disabled tier). */
	enabled: boolean;
	/** Advisor (planning) model — `none` on free (executor-only), Sonnet on Plus and Max
	 *  (Max upgrades to Opus per-message via the deep-reasoning opt-in). */
	advisor: AiAdvisor;
	/**
	 * Included AI credits per rolling 5-hour session (the session-% denominator) —
	 * `weeklyCredits × SESSION_FRACTION_OF_WEEK`, rounded.
	 */
	sessionCredits: number;
	/** Included AI credits per fixed 7-day week (the weekly-% denominator). */
	weeklyCredits: number;
	/**
	 * Per-USER session sub-cap — the most included credits ONE seat may burn inside the
	 * rolling window, so a single member can't drain the shared org allowance. A fraction
	 * of `sessionCredits`. The guard enforces this on top of the org cap when a `userId`
	 * is supplied.
	 */
	perUserSessionCredits: number;
	/** Per-USER weekly sub-cap — the same fairness bound over the fixed 7-day week. */
	perUserWeeklyCredits: number;
}

/**
 * The AI-tier ladder (final maintainer-approved allowances). Credits are cost-of-serve
 * slices ($0.001 each — see ai-credits.ts), NOT messages. The **weekly** cap is the real
 * ceiling; the **session** cap (weekly × SESSION_FRACTION_OF_WEEK over the rolling 5-hour
 * window) bounds bursts without stopping a heavy day from spending the whole week. Each
 * cap is annotated with its dollar value.
 *  - ai_free → everyone: a usable session/weekly allowance, Haiku executor only (no advisor).
 *  - ai_plus → paid AI subscription: bigger caps + a Sonnet advisor.
 *  - ai_max  → top AI subscription: the largest caps + a Sonnet advisor (Opus on demand,
 *    per-message via the deep-reasoning opt-in — see lib/config/ai.ts `getAdvisorModel`).
 *    Deep reasoning routes Opus but carries NO credit multiplier — Opus simply settles its
 *    own (higher) real cost.
 *
 * The `perUser*` sub-caps bound any single seat to a fraction of the org cap so one member
 * can't exhaust the whole workspace's included allowance.
 *
 * The figures are each tier's catalog version (`@repo/plan-catalog`), so a published version keeps
 * its allowances after a newer one goes on sale.
 */
export const AI_TIERS: Record<AiTier, AiTierSpec> = {
	ai_free: tierSpec("ai_free"),
	ai_plus: tierSpec("ai_plus"),
	ai_max: tierSpec("ai_max"),
};

/**
 * One tier's spec from its catalog version on sale now (`AI_CATALOG_VERSIONS` in
 * `@repo/plan-catalog`, where each figure is annotated with its dollar value). The advisor is Sonnet
 * where the version switches `ai.advisor` on; deep reasoning (`ai.deepReasoning`, Max only) is what
 * lets a message route to Opus, decided in lib/config/ai.ts.
 */
function tierSpec(tier: AiTier): AiTierSpec {
	const { switches, limits } = currentAiCatalogVersion(tier);
	return {
		enabled: true,
		advisor: switches["ai.advisor"] ? "sonnet" : "none",
		sessionCredits: limits["ai.sessionCredits"],
		weeklyCredits: limits["ai.weeklyCredits"],
		perUserSessionCredits: limits["ai.perUserSessionCredits"],
		perUserWeeklyCredits: limits["ai.perUserWeeklyCredits"],
	};
}

/** The spec for a tier (never throws — every AiTier has an entry). */
export function aiTierSpec(tier: AiTier): AiTierSpec {
	return AI_TIERS[tier];
}

/**
 * The effective AI tier from a stored tier + its AI-subscription status: a paid tier only
 * counts while its subscription is live (active/trialing); a lapsed/cancelled paid tier
 * falls back to `ai_free` (everyone always keeps the free allowance). `ai_free` is inert.
 */
export function effectiveAiTier(tier: AiTier, status: BillingStatus): AiTier {
	if (tier === "ai_free") return "ai_free";
	return isBillingActive(status) ? tier : "ai_free";
}

/** The billing-row columns {@link billingAiTier} reads. */
export interface AiTierBillingFields extends AiSubscriptionIds, PlanSubscriptionIds {
	aiTier: AiTier | null;
	aiSubscriptionStatus: BillingStatus | null;
	currentPeriodEnd: Date | null;
}

/**
 * The effective AI tier of a billing row: {@link effectiveAiTier}, plus the lapse of an OFF-STRIPE
 * AI grant. A paid tier with no AI subscription id behind it was granted through the operator plane
 * (`setOrgPlan` with an `ai` tier — the complimentary Early Access grant, EA-3 #7325), and it lapses
 * with the row's term end exactly as an off-Stripe plan grant does (`isManualGrantExpired`). Without
 * this, `ai_subscription_status = 'active'` with no subscription to renew or cancel it would stay paid
 * forever. A provider-backed AI tier (Stripe or Paddle) is never affected: the webhook maintains its
 * status.
 *
 * `isManualGrantExpired` is scoped to rows with no PLAN subscription at any provider, so an
 * off-provider AI grant on a row whose plan is a provider subscription never lapses here; `setOrgPlan` refuses a
 * time-limited AI grant on such a row for that reason, so the only grants in that position are
 * open-ended ones.
 */
export function billingAiTier(billing: AiTierBillingFields, now: Date = new Date()): AiTier {
	const tier = effectiveAiTier(
		billing.aiTier ?? "ai_free",
		billing.aiSubscriptionStatus ?? "none",
	);
	if (tier === "ai_free") return tier;
	if (!hasAiSubscription(billing) && isManualGrantExpired(billing, now)) {
		return "ai_free";
	}
	return tier;
}

/**
 * Resolve an org's effective AI tier from its billing record (INDEPENDENT of the org
 * plan). No row, a lapsed AI subscription, or a lapsed off-Stripe AI grant → `ai_free`. The single
 * place the guard + usage surfaces read the AI tier from.
 */
export async function resolveAiTier(orgId: string): Promise<AiTier> {
	const billing = await getOrgBilling(orgId).catch(() => null);
	if (!billing) return "ai_free";
	return billingAiTier(billing);
}

/** An org's effective AI tier plus its AI-spend hard-cap policy — one billing read. */
export interface AiPlanContext {
	tier: AiTier;
	/**
	 * The org's "never surprise me" spend policy (`organization_billing.usageHardCap`,
	 * shared with the runner-minutes guard). When ON, the AI guard pauses at the included
	 * allowance instead of auto-spending purchased top-up packs.
	 */
	hardCap: boolean;
	/** Admin org-wide weekly spend limit in credits (NULL = tier default). Only tightens. */
	orgWeeklyCapCredits: number | null;
	/** Admin per-seat weekly spend limit in credits (NULL = tier default). Only tightens. */
	perUserWeeklyCapCredits: number | null;
}

/**
 * Resolve the effective AI tier, the org's AI-spend hard-cap policy, and any admin spend
 * limits in a single billing read — the guard needs them per call. No row → free tier,
 * hard-cap off, no admin caps.
 *
 * `tx` runs the billing read on the caller's transaction (ADR 0003 §5.1 step 7: the hold reads
 * the plan after its lock, on its own connection). A read that FAILS there is still answered as
 * the free tier here, but Postgres has aborted the transaction, so the caller's next statement
 * fails and the whole transaction rolls back: on `tx` a billing-read error refuses the turn
 * rather than admitting it on a guessed plan. Without `tx` the behaviour is unchanged.
 */
export async function resolveAiPlan(
	orgId: string,
	tx?: Tx,
): Promise<AiPlanContext> {
	const billing = await (tx ? getOrgBilling(orgId, tx) : getOrgBilling(orgId)).catch(
		() => null,
	);
	if (!billing) {
		return {
			tier: "ai_free",
			hardCap: false,
			orgWeeklyCapCredits: null,
			perUserWeeklyCapCredits: null,
		};
	}
	return {
		tier: billingAiTier(billing),
		hardCap: billing.usageHardCap ?? false,
		orgWeeklyCapCredits: billing.aiOrgWeeklyCapCredits ?? null,
		perUserWeeklyCapCredits: billing.aiPerUserWeeklyCapCredits ?? null,
	};
}

/**
 * Apply an org's admin spend limits to a tier spec, producing the EFFECTIVE caps the guard
 * enforces. Admin limits only ever TIGHTEN (min): an org weekly ceiling lowers the whole
 * pool; a per-seat weekly ceiling bounds one member. Session caps track their weekly (you
 * can't spend more in a 5-hour burst than the whole week allows), and the per-seat caps can
 * never exceed the org pool.
 */
export function effectiveAiTierSpec(
	spec: AiTierSpec,
	caps: Pick<AiPlanContext, "orgWeeklyCapCredits" | "perUserWeeklyCapCredits">,
): AiTierSpec {
	const orgWeekly =
		caps.orgWeeklyCapCredits != null
			? Math.min(spec.weeklyCredits, Math.max(0, caps.orgWeeklyCapCredits))
			: spec.weeklyCredits;
	const orgSession = Math.min(spec.sessionCredits, orgWeekly);
	const perUserWeekly =
		caps.perUserWeeklyCapCredits != null
			? Math.min(spec.perUserWeeklyCredits, Math.max(0, caps.perUserWeeklyCapCredits))
			: spec.perUserWeeklyCredits;
	const perUserSession = Math.min(spec.perUserSessionCredits, perUserWeekly);
	return {
		...spec,
		weeklyCredits: orgWeekly,
		sessionCredits: orgSession,
		perUserWeeklyCredits: Math.min(perUserWeekly, orgWeekly),
		perUserSessionCredits: Math.min(perUserSession, orgSession),
	};
}
