// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bell's model (components/notifications/bell-model.ts): how the four sources become the three
// headed groups of the 2026-12-31 redraw and the four body states (#6114), and each row's one mark.

import { describe, expect, it, vi } from "vitest";
import {
	alertTier,
	buildBell,
	caseTier,
	decidedTier,
	groupShows,
	jobTier,
	type BellInputs,
} from "@/components/notifications/bell-model";
import type { NotificationFeed } from "@/hooks/use-job-notifications";
import type { ApprovalNotification } from "@/hooks/use-approval-notifications";

/** A feed in `status`. */
function feed(status: NotificationFeed["status"] = "ready"): NotificationFeed {
	return { status, retry: vi.fn() };
}

/** Every source answered, with nothing. */
function quiet(): BellInputs {
	return {
		jobs: { notifications: [], unreadCount: 0, feed: feed() },
		support: { notifications: [], unreadCount: 0, feed: feed() },
		alerts: { alerts: [], openCount: 0, feed: feed() },
		approvals: { notifications: [], waitingMore: false, unreadCount: 0, feed: feed() },
	};
}

/** An approval entry. */
function approval(over: Partial<ApprovalNotification>): ApprovalNotification {
	return {
		key: "waiting:a1",
		kind: "approval",
		id: "a1",
		reason: "waiting",
		operation: "deploy",
		summary: null,
		project_name: "payments-api",
		environment_name: "production",
		decision: null,
		person_name: "Rafael Costa",
		credential_name: null,
		at: "2026-12-31T11:54:00.000Z",
		news_at: "2026-12-31T11:10:00.000Z",
		read: false,
		...over,
	};
}

describe("buildBell — the three groups", () => {
	it("puts waiting requests under Waiting on you and decisions in Recent, newest first among jobs and cases", () => {
		const input = quiet();
		input.approvals.notifications = [
			approval({}),
			approval({ key: "decided:a2", id: "a2", reason: "decided", decision: "approved", at: "2026-12-31T08:40:00.000Z" }),
		];
		input.jobs.notifications = [
			{ jobId: "j1", jobType: "PLAN", status: "FAILED", projectName: "p", environmentName: "e", createdAt: "2026-12-31T11:15:00.000Z", readKey: "job:j1", read: false },
			{ jobId: "j2", jobType: "DEPLOY", status: "SUCCESS", projectName: "p", environmentName: "e", createdAt: "2026-12-30T10:00:00.000Z", readKey: "job:j2", read: false },
		];
		input.support.notifications = [
			{ caseId: "c1", caseNumber: 42, subject: "s", status: "pending_customer", lastAuthorType: "staff", lastMessageAt: "2026-12-31T11:22:00.000Z", readKey: "case:c1", read: false },
		];
		const m = buildBell(input);
		expect(m.waiting.map((w) => w.key)).toEqual(["waiting:a1"]);
		expect(m.recent.map((r) => r.key)).toEqual(["support-c1", "job-j1", "decided:a2", "job-j2"]);
		expect(groupShows(m, "alerts")).toBe(false);
		expect(groupShows(m, "waiting")).toBe(true);
		expect(groupShows(m, "recent")).toBe(true);
	});

	it("counts the open alerts it does not list", () => {
		const input = quiet();
		input.alerts = {
			alerts: [{ id: "a", signal: "s", title: "t", severity: "critical", events: 1, lastAt: "2026-12-31T11:34:00.000Z", projectName: null, environmentName: null }],
			openCount: 4,
			feed: feed(),
		};
		expect(buildBell(input).alertsMore).toBe(3);
		expect(buildBell(input).openAlerts).toBe(4);
	});

	it("adds jobs, cases and approvals into the unread count, never the open alerts", () => {
		const input = quiet();
		input.jobs.unreadCount = 1;
		input.support.unreadCount = 2;
		input.approvals.unreadCount = 3;
		input.alerts.openCount = 5;
		expect(buildBell(input).unreadCount).toBe(6);
	});
});

describe("buildBell — the four body states", () => {
	it("nothing anywhere, everything answered: empty", () => {
		const m = buildBell(quiet());
		expect(m.empty).toBe(true);
		expect(m.pending).toBe(false);
	});

	it("a source still reading and no rows: pending, not empty", () => {
		const input = quiet();
		input.jobs.feed = feed("pending");
		const m = buildBell(input);
		expect(m.pending).toBe(true);
		expect(m.empty).toBe(false);
	});

	it("a failed source is never empty, and is reported in its own group", () => {
		const input = quiet();
		input.support.feed = feed("error");
		input.approvals.feed = feed("error");
		const m = buildBell(input);
		expect(m.empty).toBe(false);
		expect(m.trouble.recent.failed.map((s) => s.id)).toEqual(["support"]);
		expect(m.trouble.waiting.failed.map((s) => s.id)).toEqual(["approvals"]);
		expect(groupShows(m, "recent")).toBe(true);
	});

	it("a refused source is named in its group; a refused alerts read drops out silently", () => {
		const input = quiet();
		input.jobs.feed = feed("forbidden");
		input.alerts.feed = feed("forbidden");
		const m = buildBell(input);
		expect(m.trouble.recent.refused).toEqual(["jobs"]);
		expect(m.trouble.alerts.refused).toEqual([]);
		expect(groupShows(m, "alerts")).toBe(false);
		expect(m.links).toEqual({ jobs: false, cases: true });
		// The support answer was an empty one, so the bell still says so.
		expect(m.empty).toBe(true);
	});
});

describe("each row's one status mark (Δ3)", () => {
	it.each([
		["critical", "failed"],
		["warning", "caution"],
		["info", "idle"],
	] as const)("alert %s → %s", (severity, tier) => expect(alertTier(severity)).toBe(tier));

	it.each([
		["FAILED", "failed"],
		["CANCELLED", "disabled"],
		["SUCCESS", "active"],
	] as const)("job %s → %s", (status, tier) => expect(jobTier(status)).toBe(tier));

	it.each([
		["pending_customer", "caution"],
		["open", "pending"],
		["pending_support", "pending"],
		["resolved", "idle"],
		["closed", "disabled"],
	] as const)("case %s → %s", (status, tier) => expect(caseTier(status)).toBe(tier));

	it("a denied decision is failed, an approved one done", () => {
		expect(decidedTier("denied")).toBe("failed");
		expect(decidedTier("approved")).toBe("active");
	});
});

describe("buildBell — a read still out", () => {
	it("marks the group of each pending source as loading, and that group draws", () => {
		const input = quiet();
		input.alerts.feed = feed("pending");
		input.approvals.feed = feed("pending");
		const m = buildBell(input);
		expect(m.loading).toEqual({ alerts: true, waiting: true, recent: false });
		expect(groupShows(m, "alerts")).toBe(true);
		expect(groupShows(m, "waiting")).toBe(true);
		expect(groupShows(m, "recent")).toBe(false);
		expect(m.empty).toBe(false);
	});
});
