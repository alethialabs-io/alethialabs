// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one reader of execution_metadata.cost_estimate (Go provisioner.CostEstimate). It answers a
// reason only when the runner recorded one in its own shape; anything else is "no reason known".

import { describe, expect, it } from "vitest";
import { readUnpricedReason, unpricedSentence } from "@/lib/plan/cost-estimate";

describe("readUnpricedReason", () => {
	it.each(["no_pricing_key", "estimate_failed", "no_result"] as const)("reads %s", (reason) => {
		expect(readUnpricedReason({ status: "unpriced", reason, detail: "x" })).toBe(reason);
	});

	it("a priced plan has no unpriced reason", () => {
		expect(readUnpricedReason({ status: "priced" })).toBeNull();
	});

	it.each([
		["absent (a plan from before the record)", undefined],
		["null", null],
		["an unknown status", { status: "maybe", reason: "no_pricing_key" }],
		["an unknown reason", { status: "unpriced", reason: "cosmic_rays" }],
		["unpriced with no reason", { status: "unpriced" }],
	])("%s answers no reason rather than an invented one", (_name, value) => {
		expect(readUnpricedReason(value)).toBeNull();
	});
});

// The pricing key is an environment variable on the runner. Naming it to someone who does not run
// the runner (an Alethia-operated one) hands them a step they cannot take (2026-12-23).
describe("unpricedSentence", () => {
	it("names the pricing key only to a self-hosted runner's owner", () => {
		expect(unpricedSentence("no_pricing_key", true)).toBe("no_pricing_key");
		expect(unpricedSentence("no_pricing_key", false)).toBe("pricing_unavailable");
	});

	it.each(["estimate_failed", "no_result"] as const)("says %s the same way whoever runs the runner", (reason) => {
		expect(unpricedSentence(reason, true)).toBe(reason);
		expect(unpricedSentence(reason, false)).toBe(reason);
	});

	it("a plan with no recorded reason invents none", () => {
		expect(unpricedSentence(null, true)).toBe("unknown");
		expect(unpricedSentence(null, false)).toBe("unknown");
	});
});
