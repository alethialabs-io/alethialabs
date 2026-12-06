// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The license notice bar (EDN-E4, #6939; artboards A2–A4 and C4): one thin bar above every org page
// of a self-managed instance while its license is ending, in its grace period, or expired. It sits
// in the slot the Enterprise notice uses on the hosted service and draws with the same two weights.
//
// WHO SEES IT (design Q4): holders of `license:manage` only. Everyone else meets the reason line on a
// disabled control once it bites.
//
//   expiring     calm and dismissible while more than 7 days are left; strong in the last 7
//   grace        strong, not dismissible
//   expired      calm, not dismissible: a lasting state, not a countdown

import type { InstanceLicense } from "@/types/edition.types";

/** How many days before the end the notice turns strong and cannot be dismissed. */
const STRONG_LICENSE_NOTICE_DAYS = 7;

/** Milliseconds in a day. */
const DAY_MS = 86_400_000;

/** The notice the shell shows, or none. Instants are ISO strings. */
export type LicenseNotice =
	| { kind: "expiring"; strong: boolean; endsAt: string; daysLeft: number }
	| { kind: "grace"; graceEndsAt: string; daysLeft: number }
	| { kind: "expired"; graceEndedAt: string };

/** Whole days from `now` to `at`, rounded up; never below 0. */
function daysUntil(at: string, now: Date): number {
	return Math.max(0, Math.ceil((Date.parse(at) - now.getTime()) / DAY_MS));
}

/** Which notice the license calls for, for a viewer who may or may not manage it, at `now`. */
export function licenseNoticeFor(license: InstanceLicense, canManage: boolean, now: Date): LicenseNotice | null {
	if (!canManage) return null;
	switch (license.state) {
		case "expiring": {
			if (license.expiresAt === null) return null;
			const daysLeft = daysUntil(license.expiresAt, now);
			return { kind: "expiring", strong: daysLeft <= STRONG_LICENSE_NOTICE_DAYS, endsAt: license.expiresAt, daysLeft };
		}
		case "grace":
			return license.graceEndsAt === null
				? null
				: { kind: "grace", graceEndsAt: license.graceEndsAt, daysLeft: daysUntil(license.graceEndsAt, now) };
		case "expired":
			return license.graceEndsAt === null ? null : { kind: "expired", graceEndedAt: license.graceEndsAt };
		default:
			return null;
	}
}
