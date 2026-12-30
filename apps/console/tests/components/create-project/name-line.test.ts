// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One wording per name rule (CP-31, CP-33), the free name offered for a taken one (CP-29), and the
// note that a non-Latin name's address is its Latin spelling (CP-30, CP-32).

import { describe, expect, it } from "vitest";
import { freeNameFor, nameProblem, spellsInLatin } from "@/components/create-project/name-line";

describe("nameProblem", () => {
	it("answers each rule once", () => {
		expect(nameProblem("   ")).toEqual({ key: "empty" });
		expect(nameProblem("a".repeat(101))).toEqual({ key: "tooLong", count: 101 });
		expect(nameProblem("api\u200b")).toEqual({ key: "invisible" });
		expect(nameProblem("!!! @@@")).toEqual({ key: "noLetter", name: "!!! @@@" });
		expect(nameProblem("支付")).toEqual({ key: "noAddress" });
	});

	it("passes a name that gives an address, in any of the address's scripts", () => {
		expect(nameProblem("checkout")).toBeNull();
		expect(nameProblem("Плащания")).toBeNull();
		expect(nameProblem("a".repeat(100))).toBeNull();
	});
});

describe("freeNameFor", () => {
	it("offers -2, then the next number no project holds, compared case-insensitively", () => {
		expect(freeNameFor("checkout", ["checkout"])).toBe("checkout-2");
		expect(freeNameFor("Checkout", ["checkout", "CHECKOUT-2"])).toBe("Checkout-3");
	});

	it("stays within the length rule", () => {
		const offered = freeNameFor("a".repeat(100), ["a".repeat(100)]);
		expect(offered).toHaveLength(100);
		expect(offered.endsWith("-2")).toBe(true);
	});
});

describe("spellsInLatin", () => {
	it("is said for a Cyrillic or Greek name, and not for a Latin one", () => {
		expect(spellsInLatin("Плащания")).toBe(true);
		expect(spellsInLatin("Πληρωμές")).toBe(true);
		expect(spellsInLatin("café")).toBe(false);
	});
});
