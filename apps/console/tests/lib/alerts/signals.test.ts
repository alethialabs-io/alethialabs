// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/signals.ts: which events open an alert, and how an event names its condition.

import { describe, expect, it } from "vitest";
import { ALERT_SIGNALS, isNotice, opensAlert, subjectKeyOf } from "@/lib/alerts/signals";

describe("the alert catalogue", () => {
	it("holds the 17 approved signals and the three built-in ones", () => {
		expect(ALERT_SIGNALS.size).toBe(20);
		for (const key of ["system.deploy.failed", "system.approval.waiting", "system.alerts.destination_failing", "system.alerts.paused"]) {
			expect(opensAlert(key)).toBe(true);
		}
	});

	it("a notice and an event outside the catalogue open no alert", () => {
		expect(isNotice("system.job.succeeded")).toBe(true);
		expect(opensAlert("system.job.succeeded")).toBe(false);
		expect(opensAlert("system.member.invited")).toBe(false);
		expect(opensAlert("authz.project.destroy.denied")).toBe(false);
		expect(opensAlert("toString")).toBe(false);
	});

	it("only the event-only signals are not self-resolving", () => {
		const eventOnly = [...ALERT_SIGNALS].filter(([, v]) => !v.selfResolving).map(([k]) => k);
		expect(eventOnly.sort()).toEqual(["system.project.orphan_risk", "system.usage.threshold"]);
	});
});

describe("subjectKeyOf", () => {
	it("an explicit subject key wins", () => {
		expect(subjectKeyOf({ title: "x", subject_key: "audit-stream:d1", environment_id: "e1" })).toBe("audit-stream:d1");
	});

	it("falls through from the most specific id to the org", () => {
		expect(subjectKeyOf({ title: "x", approval_id: "a", environment_id: "e" })).toBe("approval:a");
		expect(subjectKeyOf({ title: "x", runner_id: "r" })).toBe("runner:r");
		expect(subjectKeyOf({ title: "x", cluster_id: "c", environment_id: "e" })).toBe("cluster:c");
		expect(subjectKeyOf({ title: "x", environment_id: "e", job_id: "j" })).toBe("env:e");
		expect(subjectKeyOf({ title: "x", job_id: "j", project_id: "p" })).toBe("job:j");
		expect(subjectKeyOf({ title: "x", project_id: "p" })).toBe("project:p");
		expect(subjectKeyOf({ title: "x", connector_slug: "github" })).toBe("connector:github");
		expect(subjectKeyOf({ title: "x" })).toBe("org");
	});
});
