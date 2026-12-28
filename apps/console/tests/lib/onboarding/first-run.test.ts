// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The server facts behind the setup guide and the Clusters empty state: each derivation from a
// durable row, and the plan reading that must never invent a figure.

import { describe, expect, it } from "vitest";
import { cloudStepOf, deployStateOf, planCreatesOf, previewStateOf } from "@/lib/onboarding/first-run";

/** A job fact with `status`. */
function job(status: string, id = "j1") {
	return { id, status, environmentId: null, environmentName: null, createdAt: new Date(0), updatedAt: new Date(0) };
}

describe("cloudStepOf", () => {
	it("is verified for a verified account, verifying only while a check runs", () => {
		expect(cloudStepOf(null)).toBe("none");
		expect(cloudStepOf({ verified: true, status: "connected" })).toBe("verified");
		expect(cloudStepOf({ verified: false, status: "testing" })).toBe("verifying");
	});

	it("a pending placeholder — which merely viewing Connectors creates — is not a check in progress", () => {
		expect(cloudStepOf({ verified: false, status: "pending" })).toBe("none");
		expect(cloudStepOf({ verified: false, status: "failed" })).toBe("none");
	});
});

describe("previewStateOf", () => {
	it("is running while the latest PLAN has not ended, done once one succeeded, none before", () => {
		expect(previewStateOf(null, null)).toBe("none");
		expect(previewStateOf(job("QUEUED"), null)).toBe("running");
		expect(previewStateOf(job("PROCESSING"), job("SUCCESS", "j0"))).toBe("running");
		expect(previewStateOf(job("SUCCESS"), job("SUCCESS"))).toBe("done");
		expect(previewStateOf(job("FAILED"), job("SUCCESS", "j0"))).toBe("done");
		expect(previewStateOf(job("FAILED"), null)).toBe("none");
	});
});

describe("deployStateOf", () => {
	it("running beats everything; then done once any deploy succeeded; failed only when none did", () => {
		expect(deployStateOf(null, false)).toBe("none");
		expect(deployStateOf(job("CLAIMED"), true)).toBe("running");
		expect(deployStateOf(job("FAILED"), false)).toBe("failed");
		expect(deployStateOf(job("FAILED"), true)).toBe("done");
		expect(deployStateOf(job("CANCELLED"), false)).toBe("none");
		expect(deployStateOf(job("SUCCESS"), true)).toBe("done");
	});
});

describe("planCreatesOf", () => {
	it("counts the resources a stored OpenTofu plan creates", () => {
		const plan = {
			format_version: "1.2",
			resource_changes: [
				{ address: "a", type: "t", name: "a", change: { actions: ["create"] } },
				{ address: "b", type: "t", name: "b", change: { actions: ["create"] } },
				{ address: "c", type: "t", name: "c", change: { actions: ["update"] } },
			],
		};
		expect(planCreatesOf(plan)).toBe(2);
	});

	it("a plan with nothing to change creates 0; an absent or garbled result says nothing", () => {
		expect(planCreatesOf({ format_version: "1.2" })).toBe(0);
		expect(planCreatesOf(undefined)).toBeNull();
		expect(planCreatesOf({})).toBeNull();
		expect(planCreatesOf({ resource_changes: "nope" })).toBeNull();
	});
});
