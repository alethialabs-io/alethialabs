// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
	NOTIFY_JOB_TYPES,
	jobPhase,
	jobToastSentence,
} from "@/lib/jobs/toast-copy";
import { makeJob } from "../fixtures/jobs";

describe("jobPhase", () => {
	it("maps in-flight statuses to active", () => {
		expect(jobPhase("QUEUED")).toBe("active");
		expect(jobPhase("CLAIMED")).toBe("active");
		expect(jobPhase("PROCESSING")).toBe("active");
	});

	it("maps terminal statuses to their phase", () => {
		expect(jobPhase("SUCCESS")).toBe("success");
		expect(jobPhase("FAILED")).toBe("failed");
		expect(jobPhase("CANCELLED")).toBe("cancelled");
	});
});

describe("NOTIFY_JOB_TYPES", () => {
	it("includes the six user-initiated job types", () => {
		for (const t of [
			"DEPLOY",
			"DESTROY",
			"PLAN",
			"DEPLOY_RUNNER",
			"UPDATE_RUNNER",
			"DESTROY_RUNNER",
		] as const) {
			expect(NOTIFY_JOB_TYPES.has(t)).toBe(true);
		}
	});

	it("excludes internal/background job types", () => {
		for (const t of ["ANALYZE_REPO", "DETECT_DRIFT"] as const) {
			expect(NOTIFY_JOB_TYPES.has(t)).toBe(false);
		}
	});
});

describe("jobToastSentence", () => {
	it("says what finished and where, in one sentence", () => {
		expect(jobToastSentence(makeJob(), "success")).toBe("Deploy complete — web · production.");
		expect(jobToastSentence(makeJob(), "failed")).toBe("Deploy failed — web · production.");
		expect(jobToastSentence(makeJob(), "cancelled")).toBe("Deploy cancelled — web · production.");
	});

	it("falls back to a single scope segment when only one is present", () => {
		expect(jobToastSentence(makeJob({ project_name: "web", environment_name: null }), "success")).toBe(
			"Deploy complete — web.",
		);
	});

	it("says no scope when neither segment exists", () => {
		expect(jobToastSentence(makeJob({ project_name: null, environment_name: null }), "success")).toBe(
			"Deploy complete.",
		);
	});

	it("never repeats the job's error: View job opens it whole", () => {
		const sentence = jobToastSentence(makeJob({ error_message: "boom: stack trace" }), "failed");
		expect(sentence).not.toContain("boom");
	});
});
