// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A release approval's binding (lib/approvals/binding.ts, #6927): it names the environment's last
// state-writing job, not a plan, so it holds while that job is still the environment's and nothing
// ran since — and its stale sentence talks about the state, never about a plan.

import { describe, expect, it } from "vitest";
import { bindingStaleReason, lastStateWritingJob, staleMessage } from "@/lib/approvals/binding";
import { jobs } from "@/lib/db/schema";
import { fakeExecutor } from "./fake-executor";

const APPROVAL = {
	environment_id: "env-1",
	operation: "release" as const,
	plan_job_id: "job-deploy",
	plan_sha256: "a".repeat(64),
};

describe("a release approval's binding", () => {
	it("holds while its job is the environment's and nothing ran since", async () => {
		const { db } = fakeExecutor(new Map([[jobs, [[{ id: "job-deploy" }], []]]]));
		expect(await bindingStaleReason(db, APPROVAL)).toBeNull();
	});

	it("is plan_changed when the bound job is not a state-writing job of this environment", async () => {
		const { db } = fakeExecutor(new Map([[jobs, [[]]]]));
		expect(await bindingStaleReason(db, APPROVAL)).toBe("plan_changed");
	});

	it("is run_since_plan when a build, deploy or destroy was queued after it", async () => {
		const { db } = fakeExecutor(new Map([[jobs, [[{ id: "job-deploy" }], [{ id: "job-later" }]]]]));
		expect(await bindingStaleReason(db, APPROVAL)).toBe("run_since_plan");
	});

	it("binds the environment's last state-writing job, or nothing when none ran", async () => {
		expect(await lastStateWritingJob(fakeExecutor(new Map([[jobs, [[{ id: "job-destroy" }]]]])).db, "env-1")).toEqual({
			id: "job-destroy",
		});
		expect(await lastStateWritingJob(fakeExecutor(new Map([[jobs, [[]]]])).db, "env-1")).toBeNull();
	});

	it("says what went stale in terms of the state, not a plan", () => {
		expect(staleMessage("plan_changed", "release")).toMatch(/state is no longer/);
		expect(staleMessage("run_since_plan", "release")).not.toMatch(/plan/);
	});
});
