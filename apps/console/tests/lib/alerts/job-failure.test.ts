// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/job-failure.ts: the failure of a lifecycle job is one condition per environment, its
// severity follows the stage, and the next success of the same type resolves it (deploy.failed,
// destroy.failed, plan.failed; a destroy also ends cluster.missing and teardown.gave_up).

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/context", () => ({ environmentFacts: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { environmentFacts } from "@/lib/alerts/context";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import {
	emitJobFailureAlert,
	jobFailureSeverity,
	jobFailureSubject,
	resolveEnvironmentDestroyed,
	resolveJobSuccess,
} from "@/lib/alerts/job-failure";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";

beforeEach(() => vi.clearAllMocks());

describe("the failure condition", () => {
	it("is the environment, or the job when there is none", () => {
		expect(jobFailureSubject("e1", "j1")).toBe("env:e1");
		expect(jobFailureSubject(null, "j1")).toBe("job:j1");
	});

	it("a deploy failure is critical in production and a warning elsewhere; destroy critical; plan warning", () => {
		expect(jobFailureSeverity("DEPLOY", "production")).toBe("critical");
		expect(jobFailureSeverity("DEPLOY", "staging")).toBe("warning");
		expect(jobFailureSeverity("DEPLOY", undefined)).toBe("warning");
		expect(jobFailureSeverity("DESTROY", "development")).toBe("critical");
		expect(jobFailureSeverity("PLAN", "production")).toBe("warning");
	});

	it("a production deploy failure fires critical, with the stage on the event", async () => {
		vi.mocked(environmentFacts).mockResolvedValue({ stage: "production", projectId: "p1" });
		emitJobFailureAlert({
			jobId: "j1",
			jobType: "DEPLOY",
			orgId: "org-1",
			projectId: "p1",
			environmentId: "e1",
			pullRequestPlan: false,
		});
		await vi.waitFor(() =>
			expect(emitAlertEventSafe).toHaveBeenCalledWith(
				"org-1",
				"system.deploy.failed",
				expect.objectContaining({ severity: "critical", environment_stage: "production", subject_key: "env:e1" }),
			),
		);
	});

	it("a pull request's candidate plan raises nothing", async () => {
		emitJobFailureAlert({
			jobId: "j1",
			jobType: "PLAN",
			orgId: "org-1",
			projectId: "p1",
			environmentId: "e1",
			pullRequestPlan: true,
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});
});

describe("resolveJobSuccess", () => {
	it("a successful deploy resolves deploy.failed and cluster.missing on its environment", () => {
		resolveJobSuccess({ orgId: "org-1", jobType: "DEPLOY", environmentId: "e1", pullRequestPlan: false });
		expect(vi.mocked(resolveAlertSafe).mock.calls).toEqual([
			["org-1", "system.deploy.failed", "env:e1"],
			["org-1", "system.project.cluster_missing", "env:e1"],
		]);
	});

	it("a successful destroy ends every condition of the environment", () => {
		resolveJobSuccess({ orgId: "org-1", jobType: "DESTROY", environmentId: "e1", pullRequestPlan: false });
		expect(vi.mocked(resolveAlertSafe).mock.calls.map((c) => `${c[1]} ${c[2]}`)).toEqual(
			expect.arrayContaining([
				"system.destroy.failed env:e1",
				"system.project.cluster_missing env:e1",
				"system.project.reap_gave_up env:e1",
				"system.project.cluster_unreachable env:e1",
				"system.project.drift env:e1",
				"system.project.drift delivery:e1",
			]),
		);
	});

	it("an environment recorded destroyed resolves the same conditions", () => {
		resolveEnvironmentDestroyed("org-1", "e2");
		expect(resolveAlertSafe).toHaveBeenCalledWith("org-1", "system.project.cluster_missing", "env:e2");
		expect(resolveAlertSafe).toHaveBeenCalledWith("org-1", "system.project.reap_gave_up", "env:e2");
	});

	it("a successful environment plan resolves plan.failed; a PR plan, a scan and an env-less job resolve nothing", () => {
		resolveJobSuccess({ orgId: "org-1", jobType: "PLAN", environmentId: "e1", pullRequestPlan: false });
		expect(resolveAlertSafe).toHaveBeenCalledWith("org-1", "system.plan.failed", "env:e1");
		vi.mocked(resolveAlertSafe).mockClear();
		resolveJobSuccess({ orgId: "org-1", jobType: "PLAN", environmentId: "e1", pullRequestPlan: true });
		resolveJobSuccess({ orgId: "org-1", jobType: "CHART_SCAN", environmentId: "e1", pullRequestPlan: false });
		resolveJobSuccess({ orgId: "org-1", jobType: "DEPLOY", environmentId: null, pullRequestPlan: false });
		expect(resolveAlertSafe).not.toHaveBeenCalled();
	});
});
