// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// When Approve lives only in the full review (approvals final design 2026-12-26 §2): every branch.

import { describe, expect, it } from "vitest";
import { changedResources, FULL_REVIEW_RESOURCE_THRESHOLD, type ReviewFacts, reviewKind } from "@/lib/approvals/review-kind";

/** A small staging deploy the decider can approve; `over` replaces fields. */
function facts(over: Partial<ReviewFacts> = {}): ReviewFacts {
	return {
		operation: "deploy",
		status: "pending",
		canApprove: true,
		resourceCount: 3,
		stage: "staging",
		secondPersonRule: false,
		deciderIsRequester: false,
		...over,
	};
}

describe("reviewKind", () => {
	it("leaves a small staging deploy to the pane", () => {
		expect(reviewKind(facts())).toBeNull();
	});

	it("sends a destroy and a project delete to the full review", () => {
		expect(reviewKind(facts({ operation: "destroy" }))).toBe("destroy");
		expect(reviewKind(facts({ operation: "delete_project", stage: null, resourceCount: null }))).toBe("destroy");
	});

	it("leaves a release to the pane (it asks in a dialog instead)", () => {
		expect(reviewKind(facts({ operation: "release", resourceCount: null }))).toBeNull();
	});

	it("sends a plan over the threshold, and only over it", () => {
		expect(reviewKind(facts({ resourceCount: FULL_REVIEW_RESOURCE_THRESHOLD }))).toBeNull();
		expect(reviewKind(facts({ resourceCount: FULL_REVIEW_RESOURCE_THRESHOLD + 1 }))).toBe("big_plan");
	});

	it("does not guess a size it does not know", () => {
		expect(reviewKind(facts({ resourceCount: null }))).toBeNull();
	});

	it("sends a production request under the second-person rule when the decider is not the requester", () => {
		expect(reviewKind(facts({ stage: "production", secondPersonRule: true }))).toBe("second_person");
		expect(reviewKind(facts({ stage: "production", secondPersonRule: true, deciderIsRequester: true }))).toBeNull();
		expect(reviewKind(facts({ stage: "production", secondPersonRule: false }))).toBeNull();
		expect(reviewKind(facts({ stage: "staging", secondPersonRule: true }))).toBeNull();
	});

	it("puts a destroy before the size and the size before the second person", () => {
		expect(reviewKind(facts({ operation: "destroy", resourceCount: 90, stage: "production", secondPersonRule: true }))).toBe("destroy");
		expect(reviewKind(facts({ resourceCount: 90, stage: "production", secondPersonRule: true }))).toBe("big_plan");
	});

	it("answers null for anything the decider cannot approve, or that is not waiting", () => {
		expect(reviewKind(facts({ operation: "destroy", canApprove: false }))).toBeNull();
		for (const status of ["approved", "consumed", "rejected", "expired", "superseded"] as const) {
			expect(reviewKind(facts({ operation: "destroy", status }))).toBeNull();
		}
	});
});

describe("changedResources", () => {
	it("adds every action and keeps unknown unknown", () => {
		expect(changedResources({ create: 1, update: 2, replace: 3, delete: 4 })).toBe(10);
		expect(changedResources(null)).toBeNull();
	});
});
