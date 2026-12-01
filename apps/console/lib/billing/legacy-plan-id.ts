// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The pre-#7989 plan id, accepted on the way IN for one release.
//
// Until #7989 the plan sold as Pro had the internal id `team`. The database was rewritten in one
// migration, but two writers outside this repository's deploy still hold the old id:
//
//   - the payment providers. A Stripe subscription's `metadata.plan` and a Paddle transaction's
//     `custom_data.plan` keep what we wrote when the subscription was created, and the provider
//     echoes it on every event for the life of the subscription;
//   - the staff app (the private `alethialabs-io/web` repository), which calls the internal
//     platform routes with a plan id and ships on its own schedule.
//
// So every read of a plan id from those two sources accepts BOTH ids and maps the old one to `pro`.
// Nothing here is ever written: new subscriptions and every database row carry `pro` only.
//
// The alias is removed by #FOLLOWUP once that release has shipped.

import { billingPlan } from "@/lib/db/schema/enums";
import type { BillingPlan } from "@/lib/db/schema/enums";

/** The id the Pro plan carried before #7989. Read from outside sources only; never written. */
export const LEGACY_PRO_PLAN_ID = "team";

/**
 * Maps the legacy Pro id to `pro` and leaves every other value as it is. For a provider field that
 * may name either an org plan or something else (Paddle's `custom_data.plan` also carries AI tiers).
 */
export function normalizeProviderPlanValue(value: string): string {
	return value === LEGACY_PRO_PLAN_ID ? "pro" : value;
}

/**
 * The org plan a provider-supplied value names, or null when it names none. Accepts the legacy Pro
 * id (see the header) and validates against the `billing_plan` enum, so a malformed value can never
 * widen entitlements.
 */
export function providerPlanId(value: unknown): BillingPlan | null {
	if (typeof value !== "string") return null;
	const id = normalizeProviderPlanValue(value);
	return billingPlan.enumValues.find((p) => p === id) ?? null;
}

/**
 * A `z.preprocess` step for a plan id the staff app sends to an internal platform route: the legacy
 * Pro id becomes `pro`, anything else passes through untouched for the schema after it to judge.
 */
export function acceptLegacyProId(value: unknown): unknown {
	return value === LEGACY_PRO_PLAN_ID ? "pro" : value;
}
