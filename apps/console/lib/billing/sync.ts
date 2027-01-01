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
import { aiTierForPriceId, planForPriceId, type PaidAiTier, type PaidPlan } from "@/lib/billing/config";
import { alertOperator } from "@/lib/billing/operator-alert";
import { isBillingActive } from "@/lib/billing/plan";
import { reportReplacedLivePlan } from "@/lib/billing/org-plan-row";
import { type KeyedPriceRef, priceLineOfPrice } from "@/lib/billing/price-keys";
import { PRICE_LINE_METADATA_KEY, type PriceLine } from "@/lib/billing/price-line";
import {
	applyAiSubscriptionToBilling,
	claimPlanWelcome,
	type PlanSlotWrite,
	writeSubscriptionToBilling,
} from "@/lib/billing/queries";
import { sendPlanWelcomeEmail } from "@/lib/email/billing-email";
import { billingPlan } from "@/lib/db/schema/enums";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import { log } from "@/lib/observability/log";

/** The paid org plan each price line sells; the other lines sell none. */
const PLAN_OF_LINE: Readonly<Partial<Record<PriceLine, PaidPlan>>> = { pro: "pro" };

/** The standalone AI tier each price line sells; the other lines sell none. */
const AI_TIER_OF_LINE: Readonly<Partial<Record<PriceLine, PaidAiTier>>> = { ai_plus: "ai_plus", ai_max: "ai_max" };

/**
 * The paid org plan a Price sells, or null.
 *
 * ORDER: an EXACT match against a configured price id (`planForPriceId`, the `STRIPE_PRICE_*` env) decides
 * first, and the Price's own line decides only for a Price the env does not name: its
 * `metadata.alethia_line` (lib/billing/price-line.ts), or, on a Price with no tag, its lookup key
 * (lib/billing/price-keys.ts). The env names the Prices on sale today, each for one plan, so for those ids
 * it is the precise answer: the Enterprise price is Enterprise whatever tag it carries. The tag or key is
 * what places an EARLIER Price, one `stripe:setup` has since replaced, which the env can no longer name. A
 * line that disagrees with an env match for the other kind (a Price the env names as an AI tier, tagged
 * `pro`) is not a plan.
 */
export function planForPrice(price: KeyedPriceRef): PaidPlan | null {
	const configured = planForPriceId(price.id);
	if (configured) return configured;
	const line = priceLineOfPrice(price);
	const plan = line ? PLAN_OF_LINE[line] : undefined;
	if (!plan) return null;
	return aiTierForPriceId(price.id) ? null : plan;
}

/**
 * The standalone AI tier a Price sells, or null. Resolved in the order `planForPrice` states: an exact env
 * match first, then the Price's tag or key for a Price the env does not name, and a line naming an AI
 * tier on a Price the env names as a plan is not AI.
 */
export function aiTierForPrice(price: KeyedPriceRef): PaidAiTier | null {
	const configured = aiTierForPriceId(price.id);
	if (configured) return configured;
	const line = priceLineOfPrice(price);
	const tier = line ? AI_TIER_OF_LINE[line] : undefined;
	if (!tier) return null;
	return planForPriceId(price.id) ? null : tier;
}

/**
 * Resolves the org plan a subscription grants. The platform stamps `metadata.plan` when it
 * creates the subscription; we trust it for the same reason we already trust
 * `metadata.organization_id` — the platform is its sole writer — but validate it against the
 * billing_plan enum so a malformed value can never widen entitlements. This is what lets an
 * Enterprise subscription work: Enterprise is sold on a CUSTOM negotiated price, so its price is
 * not one of ours and `planForPrice` returns null. Falls back to the plan line's Price
 * (`planForPrice`: its metadata, then the env id) for self-serve Pro, whose subscription carries no
 * `metadata.plan`.
 */
export function planFromSubscription(
	sub: Stripe.Subscription,
	price: KeyedPriceRef | undefined,
): BillingPlan | null {
	const named = sub.metadata?.plan;
	const validated = billingPlan.enumValues.find((p) => p === named) ?? null;
	if (validated) return validated;
	return price ? planForPrice(price) : null;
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
 * created with TWO items the moment `STRIPE_PRICE_METER_PRO` is set — the flat per-seat plan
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
 * test is the one the webhook's sync makes (`metadata.product_type`, then `planItem` and `aiTierForPrice`), so a subscription whose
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
	if (isAiSubscription(sub)) return false;
	const price = planItem(sub)?.price;
	return !(price && aiTierForPrice(price));
}

/**
 * Whether the platform created `sub` as the standalone AI subscription: `subscribeAiTier`
 * (app/server/actions/billing.ts) stamps `metadata.product_type = "ai_subscription"`. This holds even
 * when the subscription's Price is one this build cannot place, so an AI subscription is never read as
 * an org plan.
 */
function isAiSubscription(sub: Stripe.Subscription): boolean {
	return sub.metadata?.product_type === "ai_subscription";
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
	/**
	 * Lets the org-plan write replace a DIFFERENT customer stored on the org's row. Only the server's own
	 * create-a-team bindings pass it (the link, the setup closer finishing one, and the operator's moved
	 * release; `SubscriptionBillingWrite.replaceCustomer` in lib/billing/queries.ts names them). Without it
	 * a subscription of another customer is `ignored` (`customerMayApply`).
	 */
	replaceCustomer?: boolean;
}

/**
 * What a sync did:
 *   - `applied`: the row was written;
 *   - `ignored`: the guarded write in lib/billing/queries.ts refused it (another live subscription holds the
 *     row, or the event is older than one already applied), or the subscription names no org;
 *   - `unplaced`: the subscription is LIVE on a Price this build cannot place (no `alethia_line` tag, not a
 *     configured price, no `metadata.plan`). Nothing was written, before the guarded write was reached, and
 *     an operator was alerted. The row may be stale for a paying org until a person tags the Price and
 *     re-syncs the subscription (`billing:resync`).
 */
export type SyncOutcome = "applied" | "ignored" | "unplaced";

/**
 * Applies a subscription's current state to its org's billing record, resolving the
 * org from `subscription.metadata.organization_id`. Events without it are ignored
 * (logged), so a stray Stripe object can never mutate the wrong tenant.
 *
 * The write is CONDITIONAL (#5514, see `writeSubscriptionToBilling`): it is refused when the row
 * names a different live subscription this one does not supersede, when this is an ended
 * subscription the row does not name, when the event is older than one already applied, or when the
 * row stores a different Stripe customer and the caller did not pass `replaceCustomer`. A
 * refused sync has no side effects — no welcome email — because the org is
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
	const price = item?.price;

	// STANDALONE AI subscription (ai_plus/ai_max) — a SEPARATE Stripe product from the org
	// plan. Route it to the AI columns only (never touch plan/seats), then return. A subscription the
	// platform created as the AI one goes there even when its Price cannot be placed.
	const aiTier = price ? aiTierForPrice(price) : null;
	if (aiTier || isAiSubscription(sub)) {
		return syncAiSubscriptionToBilling(orgId, sub, aiTier, eventAt);
	}

	const plan = planFromSubscription(sub, price);
	const status = mapStatus(sub.status);
	if (price && !plan && isBillingActive(status)) {
		// A LIVE subscription on a Price this build cannot place. Writing it would stamp `community` over
		// a paying org, so the row is left as it is and an operator is told instead.
		await reportUnplacedPrice(orgId, sub, price.id, "org plan");
		return "unplaced";
	}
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
		stripeCustomerId: customerOf(sub),
		stripeSubscriptionId: sub.id,
		seats: item?.quantity ?? null,
		currentPeriodEnd:
			live && item?.current_period_end
				? new Date(item.current_period_end * 1000)
				: null,
		eventAt,
		...(opts.replaceCustomer ? { replaceCustomer: true } : {}),
	});
	opts.onPlanWrite?.(write);
	if (!write.applied) {
		warnNotApplied(orgId, sub.id, status);
		return "ignored";
	}
	// D6b (ADR 0004): a paid subscription that just replaced a live `past_due` one or a live off-Stripe
	// grant is reported here, for every caller of this sync. It never throws and never cancels.
	await reportReplacedLivePlan(orgId, sub, write.before);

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
 * Reports a live subscription whose Price this build cannot place: it carries no `metadata.alethia_line`
 * and is not a configured price. The row keeps what it had, which for a subscription that just recovered
 * from `past_due` is `community`, so a paying org may be held off its plan until a person acts.
 *
 * The remedy it names is one that works. A webhook event this sync did not apply is still answered 200 and
 * recorded as done, so Stripe never redelivers it, and tagging a Price emits no subscription event. So the
 * operator tags the Price (`stripe:setup --apply`, or by hand) and then runs `billing:resync`, which reads
 * the subscription from Stripe and applies it now.
 *
 * Raised ONCE per (subscription, price): the emit carries a once-only latch key
 * (`EmitOptions.once`, lib/alerts/emit.ts), so the many events one subscription produces (renewals, seat
 * changes, retries) do not page again. The log line is written every time. Never throws.
 */
async function reportUnplacedPrice(
	orgId: string,
	sub: Stripe.Subscription,
	priceId: string,
	what: "org plan" | "AI tier",
): Promise<void> {
	await alertOperator({
		title: "Subscription on an unrecognised Stripe price",
		subject: { type: "stripe_subscription", id: sub.id },
		once: unplacedAlertKey(sub.id, priceId),
		summary:
			`subscription ${sub.id} (${sub.status}) of org ${orgId} is on price ${priceId}, which names no ` +
			`${what}: it has no metadata.${PRICE_LINE_METADATA_KEY} tag and is not a configured price. The billing ` +
			"row was not written, so it may show the org without the plan it pays for. Tag the price " +
			`(stripe:setup --apply, or metadata.${PRICE_LINE_METADATA_KEY} by hand), or set metadata.plan on the ` +
			`subscription, then run: pnpm -C apps/console billing:resync ${sub.id} --reason "<why>" --operator <your user id>`,
	});
}

/** The once-only key of the unplaced-price alert: one per subscription and price. */
export function unplacedAlertKey(subscriptionId: string, priceId: string): string {
	return `unplaced-price:${subscriptionId}:${priceId}`;
}

/** The id of the Stripe customer a subscription belongs to. */
function customerOf(sub: Stripe.Subscription): string {
	return typeof sub.customer === "string" ? sub.customer : sub.customer.id;
}

/**
 * Says, loudly, that an event did not reach the row. Not an error — a second subscription's events
 * are expected to be refused — but a reader looking at a row that disagrees with Stripe needs to
 * be able to find out why.
 */
function warnNotApplied(orgId: string, subId: string, status: BillingStatus): void {
	console.warn(
		`[stripe] subscription ${subId} (${status}) not applied to org ${orgId}: the billing row ` +
			"names a different live subscription it does not supersede, this event is older than " +
			"one already applied, or the row stores a different Stripe customer",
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
	tier: PaidAiTier | null,
	eventAt: Date | null,
): Promise<SyncOutcome> {
	const status = mapStatus(sub.status);
	if (!tier && isBillingActive(status)) {
		// A live AI subscription on a Price this build cannot place: which tier it grants is unknown, so the
		// stored tier is kept and an operator is told. A subscription that is not live lapses to `ai_free`
		// whatever its tier was, so that write needs no tier.
		const priceId = planItem(sub)?.price.id ?? "(no licensed line)";
		await reportUnplacedPrice(orgId, sub, priceId, "AI tier");
		return "unplaced";
	}
	const applied = await applyAiSubscriptionToBilling({
		organizationId: orgId,
		aiTier: tier ? effectiveAiTier(tier, status) : "ai_free",
		aiSubscriptionStatus: status,
		aiStripeSubscriptionId: sub.id,
		stripeCustomerId: customerOf(sub),
		eventAt,
	});
	if (!applied) {
		warnNotApplied(orgId, sub.id, status);
		return "ignored";
	}
	return "applied";
}
