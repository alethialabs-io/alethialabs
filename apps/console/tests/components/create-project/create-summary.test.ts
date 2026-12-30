// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The footer says what Create will make before it is pressed (CP-13, CP-38).

import { describe, expect, it } from "vitest";
import { createSummary, type SummaryInput } from "@/components/create-project/create-summary";

const BASE: SummaryInput = {
	name: "checkout",
	needsCloud: true,
	account: "Acme — AWS Production",
	region: "eu-west-1",
	scansRunning: false,
	proposedChanges: null,
};

describe("createSummary", () => {
	it("names the account and the region for a start that provisions a cloud", () => {
		expect(createSummary(BASE)).toEqual({ key: "onAccount", name: "checkout", account: "Acme — AWS Production", region: "eu-west-1" });
	});

	it("says the scan's proposal lands later while a scan runs, and counts it once ready", () => {
		expect(createSummary({ ...BASE, scansRunning: true })?.key).toBe("scanning");
		expect(createSummary({ ...BASE, proposedChanges: 6 })).toMatchObject({ key: "withProposal", count: 6 });
		expect(createSummary({ ...BASE, proposedChanges: 0 })?.key).toBe("onAccount");
	});

	it("says a blank project has no cloud, and an account-less one gets it later", () => {
		expect(createSummary({ ...BASE, needsCloud: false })).toEqual({ key: "blank", name: "checkout" });
		expect(createSummary({ ...BASE, account: null })).toEqual({ key: "noAccount", name: "checkout" });
	});

	it("says nothing without a name", () => {
		expect(createSummary({ ...BASE, name: "" })).toBeNull();
	});
});
