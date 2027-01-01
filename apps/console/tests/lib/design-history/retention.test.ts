// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Design history's retention clamp (#10694) is the Activity log's (A-39): the plan's
// `activity.retentionDays`, from the plan catalog, for Community and for a paid plan, and the Community
// figure for an actor that carries no usable entitlement. The clamp is an interim copy until #10834's
// `activityRetentionFloor` lands; this pins the two to the same catalog figure.

import { describe, expect, it } from "vitest";
import { COMMUNITY_ENTITLEMENTS, planQuotas } from "@/lib/billing/plan";
import { designHistoryRetentionDays, designHistoryRetentionFloor } from "@/lib/design-history/retention";

const NOW = new Date("2027-01-01T12:00:00.000Z");
const DAY_MS = 86_400_000;

describe("the Design history retention clamp", () => {
	it("Community reads back exactly the plan's Activity retention", () => {
		const days = designHistoryRetentionDays(COMMUNITY_ENTITLEMENTS);
		expect(days).toBe(planQuotas("community").activityRetentionDays);
		expect(designHistoryRetentionFloor(days, NOW).getTime()).toBe(NOW.getTime() - days * DAY_MS);
	});

	it("a paid plan reads back its own, longer, Activity retention", () => {
		const pro = { ...COMMUNITY_ENTITLEMENTS, quotas: planQuotas("pro") };
		const days = designHistoryRetentionDays(pro);
		expect(days).toBe(planQuotas("pro").activityRetentionDays);
		expect(days).toBeGreaterThan(planQuotas("community").activityRetentionDays);
		expect(designHistoryRetentionFloor(days, NOW).getTime()).toBe(NOW.getTime() - days * DAY_MS);
	});

	it("no entitlement, or a nonsense figure, is the Community floor — never unbounded", () => {
		const community = COMMUNITY_ENTITLEMENTS.quotas.activityRetentionDays;
		expect(designHistoryRetentionDays(undefined)).toBe(community);
		for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(designHistoryRetentionFloor(bad, NOW).getTime()).toBe(NOW.getTime() - community * DAY_MS);
		}
	});
});
