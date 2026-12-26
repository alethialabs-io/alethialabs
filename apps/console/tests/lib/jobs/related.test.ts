// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Jobs S9: the typical run time is a median — a single slow run must not move "of about N" much.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { median, TYPICAL_MIN, TYPICAL_RUNS } from "@/lib/jobs/related";

describe("median", () => {
	it("is the middle value, or the mean of the two middle ones", () => {
		expect(median([30, 10, 20])).toBe(20);
		expect(median([40, 10, 30, 20])).toBe(25);
	});

	it("is not dragged by one outlier the way a mean would be", () => {
		expect(median([600, 610, 620, 630, 7200])).toBe(620);
	});

	it("has no answer for no runs", () => {
		expect(median([])).toBeNull();
	});

	it("is taken over a small recent window, and only from a few runs up", () => {
		expect(TYPICAL_RUNS).toBe(10);
		expect(TYPICAL_MIN).toBeGreaterThan(1);
	});
});
