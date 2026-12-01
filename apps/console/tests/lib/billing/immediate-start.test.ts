// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The consumer's immediate-start consent (lib/billing/immediate-start.ts): what a consumer order must
// carry before it is minted, and the order columns it becomes. The refusal is the point — a consumer
// order without both halves is one the withdrawal accounting must refund in full (CRD art. 14(3)).

import { WITHDRAWAL_PERIOD_DAYS, withdrawalOutcome } from "@repo/legal/commerce";
import { describe, expect, it } from "vitest";
import {
	IMMEDIATE_START_CONSENT,
	IMMEDIATE_START_REQUIRED_MESSAGE,
	NO_CONSUMER_PERFORMANCE,
	orderPerformanceFor,
} from "@/lib/billing/immediate-start";

const NOW = new Date("2027-01-04T10:00:00.000Z");

describe("orderPerformanceFor", () => {
	it("records the request, the acknowledgement and the 14-day period for a consumer who gave both", () => {
		const verdict = orderPerformanceFor("consumer", IMMEDIATE_START_CONSENT, NOW);
		expect(verdict).toEqual({
			ok: true,
			performance: {
				performanceStart: "immediate",
				proportionalChargeAcknowledgedAt: NOW,
				withdrawalPeriodEndsAt: new Date(NOW.getTime() + WITHDRAWAL_PERIOD_DAYS * 86_400_000),
			},
		});
	});

	it("refuses a consumer whose consent is missing, partial or not literally true", () => {
		const malformed: unknown[] = [
			undefined,
			null,
			true,
			{},
			{ startNow: true },
			{ proportionalChargeAcknowledged: true },
			{ startNow: true, proportionalChargeAcknowledged: false },
			{ startNow: "true", proportionalChargeAcknowledged: "true" },
		];
		for (const consent of malformed) {
			expect(orderPerformanceFor("consumer", consent, NOW)).toEqual({
				ok: false,
				message: IMMEDIATE_START_REQUIRED_MESSAGE,
			});
		}
	});

	it("records nothing for an organization, whatever is sent", () => {
		expect(orderPerformanceFor("organization", undefined, NOW)).toEqual({ ok: true, performance: NO_CONSUMER_PERFORMANCE });
		expect(orderPerformanceFor("organization", IMMEDIATE_START_CONSENT, NOW)).toEqual({
			ok: true,
			performance: NO_CONSUMER_PERFORMANCE,
		});
	});

	// The record this writes is what lets the trader keep the proportion for the days supplied; the
	// accounting's own rule is in @repo/legal/commerce. Asked end to end so the two cannot drift.
	it("produces a record the withdrawal accounting retains a proportion on", () => {
		const verdict = orderPerformanceFor("consumer", IMMEDIATE_START_CONSENT, NOW);
		if (!verdict.ok) throw new Error("expected a record");
		const outcome = withdrawalOutcome({
			paidMinorUnits: 3000,
			periodDays: 30,
			daysSupplied: 10,
			performanceStart: verdict.performance.performanceStart ?? "deferred",
			acknowledgedProportionalCharge: verdict.performance.proportionalChargeAcknowledgedAt !== null,
		});
		expect(outcome.retainedMinorUnits).toBe(1000);
		expect(outcome.refundMinorUnits).toBe(2000);
	});
});
