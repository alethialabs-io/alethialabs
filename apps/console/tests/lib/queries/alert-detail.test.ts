// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { DESTINATION_FAILING_KEY } from "@/lib/alerts/signals";
import { alertFixFrom, messageKind } from "@/lib/queries/alert-detail";
import { alertSubjectOf } from "@/lib/queries/alerts-open";

describe("an alert's messages", () => {
	it("reads what each message said from the kind its writer put in the dedupe key", () => {
		// lib/alerts/lifecycle.ts writes the resolve; lib/alerts/reminders.ts the reminders.
		expect(messageKind("r1:c1:system.deploy.failed:env:e1:resolved:a1")).toBe("resolved");
		expect(messageKind("r1:c1:system.deploy.failed:env:e1:reminder:1798281340")).toBe("reminder");
		expect(messageKind("r1:c1:system.deploy.failed:env:e1:woke:1798281340")).toBe("reminder");
		expect(messageKind("r1:c1:system.deploy.failed:env:e1")).toBe("opened");
		expect(messageKind(null)).toBe("opened");
	});
});

// Where a person goes from an alert to fix it (fidelity audit ALR-1): each signal's answer, and
// what an alert is about beside its name (ALR-2/ALR-3) — never the internal subject key.
describe("an alert's fix", () => {
	const NO_CTX = { jobId: null, clusterId: null };
	const base = { subjectKey: "x:1", projectId: "p1", lastAt: "2026-12-26T09:00:00.000Z" };

	it("plans an infrastructure drift alert back to its design, listing the scan's resources", () => {
		const details = [{ address: "aws_s3_bucket.logs", type: "aws_s3_bucket", kind: "deleted" as const }];
		const scan = { scannedAt: new Date("2026-12-26T08:00:00.000Z"), details };
		expect(alertFixFrom({ ...base, signal: "system.project.drift", subjectKey: "env:e1" }, NO_CTX, scan)).toEqual({
			kind: "drift",
			projectId: "p1",
			environmentId: "e1",
			scannedAt: "2026-12-26T08:00:00.000Z",
			details,
		});
	});

	it("still offers the plan when no scan row is there, with no resources listed", () => {
		expect(alertFixFrom({ ...base, signal: "system.project.drift", subjectKey: "env:e1" }, NO_CTX, null)).toEqual({
			kind: "drift",
			projectId: "p1",
			environmentId: "e1",
			scannedAt: "2026-12-26T09:00:00.000Z",
			details: [],
		});
	});

	it("offers nothing for delivery drift, which is an ArgoCD sync and not a plan", () => {
		expect(alertFixFrom({ ...base, signal: "system.project.drift", subjectKey: "delivery:e1" }, NO_CTX, null)).toBeNull();
	});

	it("opens the job of a job signal, and the cluster of a cluster signal", () => {
		expect(alertFixFrom({ ...base, signal: "system.deploy.failed" }, { jobId: "j1", clusterId: null }, null)).toEqual({
			kind: "job",
			jobId: "j1",
		});
		expect(alertFixFrom({ ...base, signal: "system.deploy.failed" }, NO_CTX, null)).toBeNull();
		expect(
			alertFixFrom({ ...base, signal: "system.project.cluster_unreachable" }, { jobId: null, clusterId: "c1" }, null),
		).toEqual({ kind: "cluster", clusterId: "c1" });
	});

	it("opens a waiting request's review, an access change by its own key", () => {
		expect(alertFixFrom({ ...base, signal: "system.approval.waiting", subjectKey: "approval:a1" }, NO_CTX, null)).toEqual({
			kind: "approval",
			param: "selected",
			id: "a1",
		});
		expect(
			alertFixFrom({ ...base, signal: "system.approval.waiting", subjectKey: "access_change:x1" }, NO_CTX, null),
		).toEqual({ kind: "approval", param: "change", id: "x1" });
	});

	it("opens a failing destination's settings", () => {
		expect(
			alertFixFrom({ ...base, signal: DESTINATION_FAILING_KEY, subjectKey: "channel:ch1", projectId: null }, NO_CTX, null),
		).toEqual({ kind: "destination", channelId: "ch1" });
	});
});

describe("what an alert is about", () => {
	const row = { subject_key: "x:1", job_id: null, drifted: null, runner_name: null };

	it("names a job signal's job, a drift scan's count, delivery drift, and a runner", () => {
		expect(alertSubjectOf({ ...row, signal: "system.deploy.failed", job_id: "j1" })).toEqual({ kind: "job", id: "j1" });
		expect(alertSubjectOf({ ...row, signal: "system.project.drift", subject_key: "env:e1", drifted: 3 })).toEqual({
			kind: "resources",
			n: 3,
		});
		expect(alertSubjectOf({ ...row, signal: "system.project.drift", subject_key: "env:e1", drifted: 0 })).toBeNull();
		expect(alertSubjectOf({ ...row, signal: "system.project.drift", subject_key: "delivery:e1" })).toEqual({ kind: "apps" });
		expect(alertSubjectOf({ ...row, signal: "system.runner.offline", runner_name: "hetzner-1" })).toEqual({
			kind: "runner",
			name: "hetzner-1",
		});
	});

	it("names nothing more for a signal with no structured detail", () => {
		expect(alertSubjectOf({ ...row, signal: "system.approval.waiting" })).toBeNull();
		expect(alertSubjectOf({ ...row, signal: "system.deploy.failed" })).toBeNull();
	});
});
