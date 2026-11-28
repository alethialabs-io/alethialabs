// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The numbers Enterprise activation runs on (#8081), in one place. Every one is a maintainer ruling of
// 2026-11-28 unless it says otherwise.

/** One day, in milliseconds. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** How long an activation link works once sent (and once resent): 30 days, single-use. */
export const ACTIVATION_LINK_DAYS = 30;

/** A pilot's length, set by staff: 14 to 30 days. */
export const PILOT_MIN_DAYS = 14;
export const PILOT_MAX_DAYS = 30;

/**
 * The longest a pilot may run with every extension added. Not a ruling: a ceiling so an extension
 * cannot turn a pilot into an open-ended free plan by accident. Raising it is one constant.
 */
export const PILOT_MAX_TOTAL_DAYS = 90;

/** Grace after a pilot ends unsigned, before the org returns to its previous plan. */
export const PILOT_GRACE_DAYS = 7;

/** Grace after a contract ends, with everything working, before the org moves to Hobby. */
export const CONTRACT_GRACE_DAYS = 30;

/** The bucket countersigned order forms are stored in. */
export const ORDER_FORM_BUCKET = "enterprise-order-forms";

/** The largest order form PDF staff may store. */
export const ORDER_FORM_MAX_BYTES = 10 * 1024 * 1024;

/** The plan an activation puts on the org. */
export const ENTERPRISE_PLAN = "enterprise";

/** `at` plus `days` days. */
export function plusDays(at: Date, days: number): Date {
	return new Date(at.getTime() + days * DAY_MS);
}
