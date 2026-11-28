// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Deferring a PROVIDER subscription's next renewal by a gift's term (#7984) — NOT IMPLEMENTED, on
// purpose, and it says so by refusing.
//
// What the billing code exposes today (lib/billing/provider/types.ts `BillingProvider`): start a
// purchase, cancel at period end, resume a scheduled cancellation, and read events. There is no
// pause, no "extend the current period" and no credit. Paddle's API has both shapes
// (`scheduled_change: { action: "pause", resume_at }`, or `next_billed_at` moved out on a
// subscription update), and Stripe has `pause_collection` and trial extensions, but each is a change
// to the subscription code that the billing instance owns. Until it lands there, this answers
// `{ ok: false }`, the credit is recorded with `provider_deferral = 'pending'`, and a
// `provider_deferral_pending` event names it, so the billing side can drain the backlog with
// `pendingProviderDeferrals()` once the call exists.
//
// While it refuses, nothing is billed twice: an organization whose renewal could not be deferred
// keeps paying exactly what it paid before, and its credit is still owed to it. And since #8018 no
// such credit is recorded at all: `PROVIDER_DEFERRAL_AVAILABLE` is false, so a gift for a paid-Pro
// org is refused unspent. Only credits recorded before then can be in the pending backlog.

/**
 * Whether `deferProviderRenewal` can act. While false, a gift for an org that pays for Pro is refused
 * (`org_pays_for_pro`, lib/gifts/decide.ts) rather than recorded as a credit nobody can deliver
 * (#8018). Set it to true in the same change that implements the call below.
 */
export const PROVIDER_DEFERRAL_AVAILABLE = false;

/** What asking the provider for a deferral answered. */
export type ProviderDeferralResult = { ok: true } | { ok: false; reason: "provider_deferral_unavailable" };

/** The request the billing side will implement. */
export interface ProviderDeferralRequest {
	organizationId: string;
	provider: "stripe" | "paddle";
	/** How long the next renewal moves out by, in days. */
	termDays: number;
	/** The credit the deferral settles. */
	creditId: string;
}

/**
 * Asks the payment provider to push the org's next plan renewal out by `termDays`. Refuses today:
 * the subscription change belongs to the billing instance (see the header).
 */
export async function deferProviderRenewal(_request: ProviderDeferralRequest): Promise<ProviderDeferralResult> {
	return { ok: false, reason: "provider_deferral_unavailable" };
}
