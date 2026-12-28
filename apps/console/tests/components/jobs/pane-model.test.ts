// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The pane's rules (components/jobs/workspace/pane-model.ts): the hidden-tab rule, the default tab,
// and the one primary action, per job type and state (Jobs final design §3–§4).

import { describe, expect, it } from "vitest";
import {
	applyProgressOf,
	runStageOf,
	currentTab,
	defaultTab,
	hasReceipt,
	openingTab,
	type PaneJob,
	paneOpeningOf,
	primaryAction,
	tabsFor,
} from "@/components/jobs/workspace/pane-model";

const NOW = Date.parse("2026-12-26T14:02:00.000Z");
const inMinutes = (m: number) => new Date(NOW + m * 60_000).toISOString();

/** A succeeded plan with resources, nobody asked to deploy it — with overrides. */
function job(over: Partial<PaneJob> = {}): PaneJob {
	return {
		job_type: "PLAN",
		status: "SUCCESS",
		project_id: "p",
		environment_id: "e",
		plan_job_id: null,
		destroy_plan: false,
		execution_metadata: { plan_result: { resource_changes: [] } },
		approval: null,
		...over,
	};
}
const waiting = { status: "pending", expires_at: inMinutes(46) };

describe("tabsFor — a tab with nothing to show is hidden", () => {
	it("a succeeded plan: Changes, Log, Details; Approval only once a request exists", () => {
		expect(tabsFor(job())).toEqual(["changes", "log", "details"]);
		expect(tabsFor(job({ approval: waiting }))).toEqual(["changes", "log", "approval", "details"]);
	});
	it("a failed or queued plan: Log and Details", () => {
		expect(tabsFor(job({ status: "FAILED", execution_metadata: null }))).toEqual(["log", "details"]);
		expect(tabsFor(job({ status: "QUEUED", execution_metadata: null }))).toEqual(["log", "details"]);
	});
	it("a deploy that started has Changes, a queued one does not; a probe or a scan never does", () => {
		expect(tabsFor(job({ job_type: "DEPLOY", plan_job_id: "plan", execution_metadata: null }))).toEqual(["changes", "log", "details"]);
		expect(tabsFor(job({ job_type: "DEPLOY", status: "QUEUED", execution_metadata: null }))).toEqual(["log", "details"]);
		expect(tabsFor(job({ job_type: "PROBE_CLUSTER", execution_metadata: null }))).toEqual(["log", "details"]);
	});
	it("a drift check has Changes once it recorded a posture", () => {
		const drift = job({
			job_type: "DETECT_DRIFT",
			execution_metadata: { drift_posture: { in_sync: false, drifted: 3, unmanaged: 0, unmanaged_known: true } },
		});
		expect(tabsFor(drift)).toEqual(["changes", "log", "details"]);
	});
});

describe("defaultTab", () => {
	it("Approval while a request waits, Log for live and failed, Changes for a finished plan, Details for a probe", () => {
		expect(defaultTab(job({ approval: waiting }), NOW)).toBe("approval");
		expect(defaultTab(job({ status: "PROCESSING" }), NOW)).toBe("log");
		expect(defaultTab(job({ status: "FAILED" }), NOW)).toBe("log");
		expect(defaultTab(job(), NOW)).toBe("changes");
		expect(defaultTab(job({ job_type: "PROBE_CLUSTER", execution_metadata: null }), NOW)).toBe("details");
	});
	it("a link's tab wins only when this job has it", () => {
		expect(currentTab(job(), "details", NOW)).toBe("details");
		expect(currentTab(job({ status: "FAILED", execution_metadata: null }), "changes", NOW)).toBe("log");
	});
});

describe("paneOpeningOf — what the job page's route skeleton draws (RUBRIC B2)", () => {
	it("a request that waits opens on Approval, the tab with four steps side by side", () => {
		expect(paneOpeningOf(job({ approval: waiting }), NOW)).toEqual({ tabs: ["changes", "log", "approval", "details"], tab: "approval", note: false });
	});
	it("a finished plan opens on Changes, a failed one on Log — the same rule the pane follows", () => {
		expect(paneOpeningOf(job(), NOW).tab).toBe(currentTab(job(), null, NOW));
		expect(paneOpeningOf(job({ status: "FAILED", execution_metadata: null }), NOW)).toEqual({ tabs: ["log", "details"], tab: "log", note: false });
	});
	it("carries the review's note only for an Approval opening", () => {
		expect(paneOpeningOf(job({ approval: waiting }), NOW, true).note).toBe(true);
		// A note on a request that no longer opens the Approval tab draws nothing there.
		expect(paneOpeningOf(job({ approval: { status: "pending", expires_at: inMinutes(-1) } }), NOW, true).note).toBe(false);
	});
	it("an expired request no longer opens on Approval", () => {
		expect(paneOpeningOf(job({ approval: { status: "pending", expires_at: inMinutes(-1) } }), NOW).tab).toBe("changes");
	});
	it("the link's tab wins when the job has it, and a tab it does not have falls back", () => {
		const opening = paneOpeningOf(job({ approval: waiting }), NOW);
		expect(openingTab(opening, "log")).toBe("log");
		expect(openingTab(opening, null)).toBe("approval");
		expect(openingTab(paneOpeningOf(job({ status: "FAILED", execution_metadata: null }), NOW), "changes")).toBe("log");
	});
});

describe("primaryAction — at most one", () => {
	it("Cancel while live; Review while a request waits; Deploy for an unrequested plan", () => {
		expect(primaryAction(job({ status: "QUEUED" }), NOW)).toBe("cancel");
		expect(primaryAction(job({ approval: waiting }), NOW)).toBe("review");
		expect(primaryAction(job(), NOW)).toBe("deploy");
	});
	it("no Deploy for a destroy plan or once a request was decided", () => {
		expect(primaryAction(job({ destroy_plan: true }), NOW)).toBeNull();
		expect(primaryAction(job({ approval: { status: "rejected", expires_at: inMinutes(-5) } }), NOW)).toBeNull();
	});
	it("Re-plan for a failed plan or deploy — absent once it was re-planned, and never for a destroy", () => {
		expect(primaryAction(job({ status: "FAILED" }), NOW)).toBe("replan");
		expect(primaryAction(job({ job_type: "DEPLOY", status: "CANCELLED" }), NOW)).toBe("replan");
		expect(primaryAction(job({ status: "FAILED" }), NOW, "later-plan")).toBeNull();
		expect(primaryAction(job({ job_type: "DESTROY", status: "FAILED" }), NOW)).toBeNull();
	});
	it("a receipt exists only for a succeeded apply plan, deploy or destroy", () => {
		expect(hasReceipt(job())).toBe(true);
		expect(hasReceipt(job({ destroy_plan: true }))).toBe(false);
		expect(hasReceipt(job({ job_type: "DEPLOY", status: "FAILED" }))).toBe(false);
	});
});

describe("applyProgressOf (S8)", () => {
	it("counts the applied resources and names the one being changed", () => {
		const meta = {
			apply_result: {
				resources: [
					{ address: "a.one", state: "applied" },
					{ address: "a.two", state: "applying" },
					{ address: "a.three", state: "pending" },
				],
			},
		};
		expect(applyProgressOf(meta)).toEqual({ applied: 1, total: 3, applying: "a.two" });
	});

	it("is null when the runner recorded nothing", () => {
		expect(applyProgressOf(null)).toBeNull();
		expect(applyProgressOf({})).toBeNull();
		expect(applyProgressOf({ apply_result: { resources: [] } })).toBeNull();
	});
});

describe("runStageOf (the cancel a live job gets)", () => {
	it("queued until a runner claims it, reading before the apply, applying from the apply on", () => {
		expect(runStageOf("QUEUED", null)).toBe("queued");
		expect(runStageOf("CLAIMED", null)).toBe("reading");
		expect(runStageOf("PROCESSING", null)).toBe("reading");
		expect(runStageOf("PROCESSING", "plan")).toBe("reading");
		expect(runStageOf("PROCESSING", "apply")).toBe("applying");
		expect(runStageOf("PROCESSING", "configure")).toBe("applying");
	});
});
