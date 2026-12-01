// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The single write path that maps a Stripe subscription onto an org's
// organization_billing record (the row that decides entitlements). Idempotent per
// subscription, so a replayed webhook event and the synchronous post-payment link step both
// converge to the same state — and guarded across subscriptions, so one subscription's events
// cannot overwrite a row naming another live one (#5514, lib/billing/queries.ts). Shared by the Stripe webhook
// (app/api/webhooks/stripe/route.ts) and the new-org link action (server/actions/billing).

import type Stripe from "stripe";
import { effectiveAiTier } from "@/lib/billing/ai-plan";
import { aiTierForPriceId, planForPriceId } from "@/lib/billing/config";
import { ensureIncludedCredit } from "@/lib/billing/credit-grants";
import { isBillingActive } from "@/lib/billing/plan";
import { reportReplacedLivePlan } from "@/lib/billing/org-plan-row";
import {
	applyAiSubscriptionToBilling,
	claimPlanWelcome,
	type PlanSlotWrite,
	writeSubscriptionToBilling,
} from "@/lib/billing/queries";
import { sendPlanWelcomeEmail } from "@/lib/email/billing-email";
import { providerPlanId } from "@/lib/billing/legacy-plan-id";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import { log } from "@/lib/observability/log";

/**
 * Resolves the org plan a subscription grants. The platform stamps `metadata.plan` when it
 * creates the subscription; we trust it for the same reason we already trust
 * `metadata.organization_id` — the platform is its sole writer — but validate it against the
 * billing_plan enum (through `providerPlanId`, which also maps the pre-#7989 Pro id `team` to
 * `pro` for subscriptions created before the rename) so a malformed value can never widen entitlements. This is what lets an
 * Enterprise subscription work: Enterprise is sold on a CUSTOM negotiated price, so its price id
 * is not one of the STRIPE_PRICE_* env prices and `planForPriceId` returns null (which would
 * otherwise silently write the org back to community). Falls back to the price-id map for
 * self-serve Pro, whose subscription carries no `metadata.plan`.
 */
export function planFromSubscription(
	sub: Stripe.Subscription,
	priceId: string | undefined,
): BillingPlan | null {
	const validated = providerPlanId(sub.metadata?.plan);
	if (validated) return validated;
	return priceId ? planForPriceId(priceId) : null;
}

/** Stripe subscription.status → our billing_status. */
export function mapStatus(s: Stripe.Subscription.Status): BillingStatus {
	switch (s) {
		case "active":
			return "active";
		case "trialing":
			return "trialing";
		case "past_due":
		case "unpaid":
			return "past_due";
		case "canceled":
		case "incomplete_expired":
			return "canceled";
		default:
			return "none";
	}
}

/**
 * The subscription's PLAN-bearing line: the LICENSED item, never the metered runner-minutes
 * add-on. Returns `undefined` when the subscription carries no licensed item at all.
 *
 * NOT `items.data[0]`, and the difference is a paying org's entitlement. A Pro subscription is
 * created with TWO items the moment `STRIPE_PRICE_METER_TEAM` is set — the flat per-seat plan
 * price plus the graduated METERED price (`planCreateItems`, app/server/actions/billing.ts). The
 * Stripe API does not promise `items.data` in creation order, so position 0 is whichever line the
 * API happened to list first; when that is the meter, `planForPriceId` returns null and the write
 * below stamps `community` over a live Pro subscription. `seats` and `currentPeriodEnd` come off
 * the same item and would be wrong in the same silent way.
 *
 * The predicate is the price's own `usage_type` — the identical question `getBillingSummary`
 * (app/server/actions/billing.ts) and `syncOrgSeats` (lib/billing/seats.ts) already ask, in the
 * same words. A price with no `recurring` at all counts as the plan line, matching both.
 *
 * The `undefined` case is not a fallback to position 0 on purpose: a subscription made of nothing
 * but metered lines is a shape this platform never creates, and resolving the plan from
 * `metadata.plan` alone (see `planFromSubscription`) is the fail-closed answer. Guessing from a
 * meter price is how the defect above reappears wearing a different name.
 */
export function planItem(
	sub: Stripe.Subscription,
): Stripe.SubscriptionItem | undefined {
	return sub.items.data.find((i) => i.price.recurring?.usage_type !== "metered");
}

/**
 * Whether `sub` is an org-plan subscription rather than the standalone AI one. A classifier only: the AI
 * test is the one the webhook's sync makes (`planItem`, then `aiTierForPriceId`), so a subscription whose
 * plan line carries an AI price is AI, and every other one counts as a plan — including one with no
 * licensed line, so a caller refuses on what it cannot place. It reads no status and no
 * `organization_id`; each caller applies its own filter at its call site:
 *   - F3's org-plan live check (`app/server/actions/billing.ts`, ADR 0002 §10.2 F3): any live
 *     (`active`, `trialing`, `past_due`) subscription on the org's customer that this calls a plan;
 *   - the moved release (`scripts/payment-holds.ts`, ADR 0002 §5.8 row 12): any subscription other than
 *     X with `organization_id = T` that has not ended (`canceled`, `incomplete_expired`) and that this
 *     calls a plan.
 */
export function isOrgPlanSubscription(sub: Stripe.Subscription): boolean {
	const priceId = planItem(sub)?.price.id;
	return !(priceId && aiTierForPriceId(priceId));
}

/** How a sync call was sourced. */
export interface SyncOptions {
	/**
	 * Stripe's `created` time of the event that carried (or triggered the retrieval of) this
	 * subscription. It is the out-of-order watermark: an event older than the newest one already
	 * applied for the same subscription is refused. Omitted by server actions, which read the
	 * subscription live from Stripe — but a live read CAN be stale by the time it is written (the
	 * create-a-team link's `subscriptions.update` returns `incomplete` while the `active` webhook
	 * lands first). Without an event time the write may therefore only hold or raise the row's
	 * lifecycle rank for the subscription it already names, never lower it (#5547, see
	 * `sameSubscriptionMayApply` in lib/billing/queries.ts).
	 */
	eventAt?: Date;
	/**
	 * Told what the guarded org-plan write did, when the sync reached it: whether it applied, and the
	 * slot it decided against, read with the row locked (`PlanSlotWrite`). Not called for a subscription
	 * with no `organization_id`, or for the AI product, which writes the AI columns. The webhook handler
	 * passes it to run R2 and D6b′ (lib/billing/org-plan-row.ts).
	 */
	onPlanWrite?: (write: PlanSlotWrite) => void;
}

/** Whether a sync wrote the row, or was refused by the guard in lib/billing/queries.ts. */
export type SyncOutcome = "applied" | "ignored";

/**
 * Applies a subscription's current state to its org's billing record, resolving the
 * org from `subscription.metadata.organization_id`. Events without it are ignored
 * (logged), so a stray Stripe object can never mutate the wrong tenant.
 *
 * The write is CONDITIONAL (#5514, see `writeSubscriptionToBilling`): it is refused when the row
 * names a different live subscription this one does not supersede, when this is an ended
 * subscription the row does not name, or when the event is older than one already applied. A
 * refused sync has no side effects — no included credit, no welcome email — because the org is
 * not on this subscription. An applied org-plan write that replaced a live `past_due` subscription
 * or a live off-Stripe grant raises the two-live alert (ADR 0004 D6b, `reportReplacedLivePlan`).
 */
export async function syncSubscriptionToBilling(
	sub: Stripe.Subscription,
	opts: SyncOptions = {},
): Promise<SyncOutcome> {
	const eventAt = opts.eventAt ?? null;
	const orgId = sub.metadata?.organization_id;
	if (!orgId) {
		console.warn(
			`[stripe] subscription ${sub.id} has no organization_id metadata — ignored`,
		);
		return "ignored";
	}
	const item = planItem(sub);
	if (!item && sub.items.data.length > 0) {
		// Loud rather than silent: everything below now resolves from `metadata.plan` alone, and a
		// reader looking at a `community` row needs to be able to find out why.
		console.warn(
			`[stripe] subscription ${sub.id} carries ${sub.items.data.length} item(s) and none is a ` +
				"licensed plan line — syncing from metadata.plan only",
		);
	}
	const priceId = item?.price.id;

	// STANDALONE AI subscription (ai_plus/ai_max) — a SEPARATE Stripe product from the org
	// plan. Route it to the AI columns only (never touch plan/seats), then return.
	const aiTier = priceId ? aiTierForPriceId(priceId) : null;
	if (aiTier) {
		return syncAiSubscriptionToBilling(orgId, sub, aiTier, eventAt);
	}

	const plan = planFromSubscription(sub, priceId);
	const status = mapStatus(sub.status);
	// Only a LIVE subscription (active/trialing) grants a paid plan or shows a renewal
	// date. An `incomplete` (→ "none"), `past_due`, or `canceled` sub keeps the org on
	// community — otherwise an UNPAID "upgrade" would light up Pro in the billing panel
	// (and diverge from the app-shell, which already gates the effective plan on
	// isBillingActive). We still retain stripeSubscriptionId/seats so the panel can show
	// and clean up a pending sub; Stripe auto-expires an abandoned incomplete one.
	const live = isBillingActive(status);
	const write = await writeSubscriptionToBilling({
		organizationId: orgId,
		plan: live && plan ? plan : "community",
		status,
		stripeCustomerId:
			typeof sub.customer === "string" ? sub.customer : sub.customer.id,
		stripeSubscriptionId: sub.id,
		seats: item?.quantity ?? null,
		currentPeriodEnd:
			live && item?.current_period_end
				? new Date(item.current_period_end * 1000)
				: null,
		eventAt,
	});
	opts.onPlanWrite?.(write);
	if (!write.applied) {
		warnNotApplied(orgId, sub.id, status);
		return "ignored";
	}
	// D6b (ADR 0004): a paid subscription that just replaced a live `past_due` one or a live off-Stripe
	// grant is reported here, for every caller of this sync. It never throws and never cancels.
	await reportReplacedLivePlan(orgId, sub, write.before);

	// Grant the plan's monthly included usage credit for this period (idempotent,
	// best-effort). Runs on activation + each renewal sync.
	await ensureIncludedCredit(sub);

	// First time this org reaches a paid plan (trial or paid) → welcome email, exactly
	// once. The claim is atomic (welcomed_at IS NULL), so renewals/updates and racing
	// sync calls never re-send; a mail failure is best-effort (never fails the sync).
	if (status === "active" || status === "trialing") {
		if (await claimPlanWelcome(orgId)) {
			try {
				await sendPlanWelcomeEmail(sub);
			} catch (err) {
				log.error(`[stripe] plan-welcome email failed for ${orgId}`, { org_id: orgId, err });
			}
		}
	}
	return "applied";
}

/**
 * Says, loudly, that an event did not reach the row. Not an error — a second subscription's events
 * are expected to be refused — but a reader looking at a row that disagrees with Stripe needs to
 * be able to find out why.
 */
function warnNotApplied(orgId: string, subId: string, status: BillingStatus): void {
	console.warn(
		`[stripe] subscription ${subId} (${status}) not applied to org ${orgId}: the billing row ` +
			"names a different live subscription it does not supersede, or this event is older than " +
			"one already applied",
	);
}

/**
 * Applies a standalone AI subscription's state to its org's AI columns only. A live
 * (active/trialing) subscription keeps the paid `ai_tier`; anything else lapses the org
 * back to `ai_free` (effectiveAiTier) while retaining the subscription id so the panel can
 * show/clean up a pending sub. The org plan is untouched — AI is orthogonal. Guarded exactly as
 * the plan write is, over the AI subscription columns.
 */
async function syncAiSubscriptionToBilling(
	orgId: string,
	sub: Stripe.Subscription,
	tier: "ai_plus" | "ai_max",
	eventAt: Date | null,
): Promise<SyncOutcome> {
	const status = mapStatus(sub.status);
	const applied = await applyAiSubscriptionToBilling({
		organizationId: orgId,
		aiTier: effectiveAiTier(tier, status),
		aiSubscriptionStatus: status,
		aiStripeSubscriptionId: sub.id,
		eventAt,
	});
	if (!applied) {
		warnNotApplied(orgId, sub.id, status);
		return "ignored";
	}
	return "applied";
}
