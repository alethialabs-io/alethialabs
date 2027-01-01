// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10688 (GP-X-11): a lost Activity write is COUNTED and ALERTS through the platform alert pipeline; it
// never fails the person's action and is never swallowed without a count. Held for the after-commit
// path (recordAfterCommit), the PDP's fire-and-forget path (recordActivity), and the alert's latch.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	lost: vi.fn(),
	emit: vi.fn(async () => undefined),
	logError: vi.fn(),
	insert: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/observability/metrics", () => ({ recordActivityWriteLost: h.lost }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: h.emit, emitActionEvent: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: { error: h.logError, warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({ insert: () => ({ values: h.insert }) }) }));

import { recordActivity } from "@/lib/authz/activity";
import { ACTIVITY_WRITE_LOST_EVENT } from "@/lib/alerts/catalog";
import {
	ACTIVITY_LOST_ALERT_LATCH_MS,
	recordAfterCommit,
	reportLostActivityWrite,
	resetActivityLostLatches,
} from "@/lib/events/lost-write";

const ORG = "22222222-2222-2222-2222-222222222222";
const OPERATOR = "99999999-9999-9999-9999-999999999999";

beforeEach(() => {
	vi.clearAllMocks();
	resetActivityLostLatches();
	vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", OPERATOR);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("recordAfterCommit", () => {
	it("answers true and reports nothing when the write lands", async () => {
		await expect(recordAfterCommit(async () => undefined, { path: "after_commit", event: "approval.approved", orgId: ORG })).resolves.toBe(true);
		expect(h.lost).not.toHaveBeenCalled();
		expect(h.emit).not.toHaveBeenCalled();
	});

	it("a failed write is counted, logged and alerts — and is answered, never thrown", async () => {
		const ok = await recordAfterCommit(
			async () => {
				throw new Error("db down");
			},
			{ path: "after_commit", event: "approval.approved", orgId: ORG },
		);
		expect(ok).toBe(false);
		expect(h.lost).toHaveBeenCalledWith("after_commit");
		expect(h.logError).toHaveBeenCalledWith(
			"[activity] an Activity-log write was lost",
			expect.objectContaining({ path: "after_commit", event: "approval.approved", org_id: ORG }),
		);
		expect(h.emit).toHaveBeenCalledWith(
			OPERATOR,
			ACTIVITY_WRITE_LOST_EVENT,
			expect.objectContaining({ severity: "critical", resource_type: "activity_log", resource_id: "after_commit" }),
		);
	});
});

describe("reportLostActivityWrite — the alert is latched, the count is not", () => {
	it("counts every loss but pages once per window per path", () => {
		const t = 1_000_000;
		const lost = { path: "system", event: "deploy.succeeded", orgId: ORG } as const;
		reportLostActivityWrite(lost, new Error("x"), t);
		reportLostActivityWrite(lost, new Error("x"), t + 1000);
		expect(h.lost).toHaveBeenCalledTimes(2);
		expect(h.emit).toHaveBeenCalledTimes(1);
		// Another path is its own latch.
		reportLostActivityWrite({ ...lost, path: "pdp" }, new Error("x"), t + 2000);
		expect(h.emit).toHaveBeenCalledTimes(2);
		// The window passes: it pages again.
		reportLostActivityWrite(lost, new Error("x"), t + ACTIVITY_LOST_ALERT_LATCH_MS + 1);
		expect(h.emit).toHaveBeenCalledTimes(3);
	});

	it("still counts and logs with no operator org configured (a self-hosted install)", () => {
		vi.stubEnv("ALETHIA_PLATFORM_ALERT_ORG_ID", "");
		reportLostActivityWrite({ path: "pdp", event: "project.edit", orgId: ORG }, new Error("x"));
		expect(h.lost).toHaveBeenCalledWith("pdp");
		expect(h.logError).toHaveBeenCalled();
		expect(h.emit).not.toHaveBeenCalled();
	});

	it("a failing alert delivery is logged, not thrown", async () => {
		h.emit.mockRejectedValueOnce(new Error("alert pipe down"));
		expect(() => reportLostActivityWrite({ path: "pdp", event: "project.edit", orgId: ORG }, new Error("x"))).not.toThrow();
		await new Promise((r) => setTimeout(r, 0));
		expect(h.logError).toHaveBeenCalledWith(`[alerts] emit failed (${ACTIVITY_WRITE_LOST_EVENT})`, expect.anything());
	});
});

describe("recordActivity — the PDP's fire-and-forget write", () => {
	it("a failed insert is counted on the pdp path with its catalogued event, and the caller is not failed", async () => {
		h.insert.mockRejectedValueOnce(new Error("db down"));
		expect(() =>
			recordActivity({ userId: "u", orgId: ORG }, "edit", { type: "project", id: "p" }),
		).not.toThrow();
		await new Promise((r) => setTimeout(r, 0));
		expect(h.lost).toHaveBeenCalledWith("pdp");
		expect(h.logError).toHaveBeenCalledWith(
			"[activity] an Activity-log write was lost",
			expect.objectContaining({ path: "pdp", event: "project.edit", org_id: ORG }),
		);
	});
});
