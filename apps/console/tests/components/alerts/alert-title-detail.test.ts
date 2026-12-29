// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// An alert row prints the signal's name, then what the alert's own title ADDS (fidelity re-audit
// 2026-12-29: "Destination failing — Destination failing: Platform on-call webhook" and "Waiting for
// approval — Approval waiting: payments-api / production" said the same thing twice).

import { describe, expect, it } from "vitest";
import { titleDetail } from "@/components/alerts/alerts-labels";

describe("what an alert's title adds to its row", () => {
	it("drops the title's own signal lead", () => {
		expect(titleDetail("Destination failing: Platform on-call webhook", "Destination failing", null)).toBe(
			"Platform on-call webhook",
		);
	});

	it("adds nothing when what remains is the where line the row already prints", () => {
		expect(
			titleDetail("Approval waiting: payments-api / production", "Waiting for approval", "payments-api / production"),
		).toBeNull();
	});

	it("adds nothing when the title is the name", () => {
		expect(titleDetail("Runner offline", "Runner offline", null)).toBeNull();
	});

	it("keeps a title with no lead that says something else", () => {
		expect(titleDetail("Usage at 80% of the plan", "Usage", null)).toBe("Usage at 80% of the plan");
	});
});
