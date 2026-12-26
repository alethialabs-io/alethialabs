// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The recommended rules (lib/alerts/recommended.ts): six rules, each matching only signals that open
// an alert, and the ones an org already has (by name) are not created twice.

import { describe, expect, it } from "vitest";
import { missingRecommendedRules, RECOMMENDED_RULES } from "@/lib/alerts/recommended";
import { opensAlert } from "@/lib/alerts/signals";

describe("RECOMMENDED_RULES", () => {
	it("are R1 to R6, each matching only alert signals", () => {
		expect(RECOMMENDED_RULES.map((r) => r.id)).toEqual(["R1", "R2", "R3", "R4", "R5", "R6"]);
		for (const rule of RECOMMENDED_RULES) {
			for (const pattern of rule.event_patterns) expect(opensAlert(pattern), `${rule.id}: ${pattern}`).toBe(true);
		}
	});

	it("narrow deploy failures and drift to production", () => {
		const byId = new Map(RECOMMENDED_RULES.map((r) => [r.id, r]));
		expect(byId.get("R1")?.match.stages).toEqual(["production"]);
		expect(byId.get("R3")?.match.stages).toEqual(["production"]);
	});
});

describe("missingRecommendedRules", () => {
	it("skips the rules an org already has, whatever their case", () => {
		const missing = missingRecommendedRules(["usage limits", " Clusters down "]);
		expect(missing.map((r) => r.id)).toEqual(["R1", "R2", "R3", "R5"]);
	});
});
