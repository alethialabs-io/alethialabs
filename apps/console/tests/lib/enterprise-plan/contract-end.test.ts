// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// When an Enterprise contract ends (lib/enterprise-plan/contract-end.ts, #8083): which ending notice is
// owed when, and how far ahead the sweep looks.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));

import { CONTRACT_ENDING_LEADS, contractEndHorizon, owedEndingLead } from "@/lib/enterprise-plan/contract-end";
import { DAY_MS } from "@/lib/enterprise-plan/constants";
import { planEndOf } from "@/lib/enterprise-plan/records";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const inDays = (d: number) => new Date(NOW.getTime() + d * DAY_MS);

describe("owedEndingLead", () => {
	it("owes nothing more than 60 days out", () => {
		expect(owedEndingLead(inDays(60.01), NOW)).toBeNull();
	});

	it("owes 60 from 60 days down to 30, then 30 down to 7, then 7", () => {
		expect(owedEndingLead(inDays(60), NOW)).toBe(60);
		expect(owedEndingLead(inDays(30.5), NOW)).toBe(60);
		expect(owedEndingLead(inDays(30), NOW)).toBe(30);
		expect(owedEndingLead(inDays(7.5), NOW)).toBe(30);
		expect(owedEndingLead(inDays(7), NOW)).toBe(7);
		expect(owedEndingLead(inDays(0.01), NOW)).toBe(7);
	});

	it("owes no ending notice once the term has ended (the ended notice takes over)", () => {
		expect(owedEndingLead(NOW, NOW)).toBeNull();
		expect(owedEndingLead(inDays(-1), NOW)).toBeNull();
	});

	it("announces at 60, 30 and 7 days, as ruled", () => {
		expect([...CONTRACT_ENDING_LEADS]).toEqual([60, 30, 7]);
	});
});

describe("the windows", () => {
	it("looks 60 days ahead", () => {
		expect(contractEndHorizon(NOW).toISOString()).toBe(inDays(60).toISOString());
	});

	it("keeps Enterprise for 30 days of grace after the end", () => {
		const end = new Date("2027-11-27T00:00:00.000Z");
		expect(planEndOf({ kind: "contract", termEnd: end })?.toISOString()).toBe("2027-12-27T00:00:00.000Z");
	});
});
