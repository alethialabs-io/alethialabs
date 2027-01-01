// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How far back a Design history read may reach (#10694): the plan's Activity retention, clamped on the
// server the way the Activity log is (DECISIONS A-39), computed from the actor's entitlements and never
// from the request.
//
// INTERIM COPY. #10688 (PR #10834) adds this exact clamp for the Activity log as
// `activityReadScopeOf` / `activityRetentionFloor` in lib/queries/activity.ts. Until that lands, this
// module carries the same rule over the same entitlement (`quotas.activityRetentionDays`), and its test
// pins it to the plan catalog for Community and a paid plan; once #10834 is on dev, the Design history
// read switches to that helper and this file is deleted.

import type { Entitlements } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

const DAY_MS = 86_400_000;

/** A retention in days, or the Community figure for a missing, non-finite or non-positive one. */
function usableDays(days: number | undefined): number {
	return days !== undefined && Number.isFinite(days) && days > 0 ? days : COMMUNITY_ENTITLEMENTS.quotas.activityRetentionDays;
}

/** The retention, in days, that `entitlements` grant; the Community figure when there are none. */
export function designHistoryRetentionDays(entitlements: Entitlements | undefined | null): number {
	return usableDays(entitlements?.quotas.activityRetentionDays);
}

/** The earliest instant a plan with `retentionDays` may read, as of `now`. */
export function designHistoryRetentionFloor(retentionDays: number, now: Date = new Date()): Date {
	return new Date(now.getTime() - usableDays(retentionDays) * DAY_MS);
}
