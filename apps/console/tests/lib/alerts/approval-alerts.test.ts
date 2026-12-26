// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/approval-alerts.ts: one "Waiting on a person" alert per approval, keyed by its kind and
// id, raised when asked for and resolved when decided or lapsed.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import {
	APPROVAL_WAITING_KEY,
	approvalSubject,
	raiseApprovalWaiting,
	resolveApprovalWaiting,
} from "@/lib/alerts/approval-alerts";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";

beforeEach(() => vi.clearAllMocks());

describe("approval alerts", () => {
	it("keys each kind apart", () => {
		expect(approvalSubject("apply", "a")).toBe("approval:a");
		expect(approvalSubject("promotion", "p")).toBe("promotion:p");
		expect(approvalSubject("access_change", "c")).toBe("access_change:c");
	});

	it("raises a warning carrying the approval, project and environment", () => {
		raiseApprovalWaiting({ orgId: "o", kind: "apply", id: "a", title: "T", projectId: "p", environmentId: "e" });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			APPROVAL_WAITING_KEY,
			expect.objectContaining({
				title: "T",
				severity: "warning",
				approval_id: "a",
				project_id: "p",
				environment_id: "e",
				subject_key: "approval:a",
			}),
		);
	});

	it("a promotion carries its promotion id, not an approval id", () => {
		raiseApprovalWaiting({ orgId: "o", kind: "promotion", id: "p1", promotionId: "p1", title: "T" });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			APPROVAL_WAITING_KEY,
			expect.objectContaining({ approval_id: undefined, promotion_id: "p1", subject_key: "promotion:p1" }),
		);
	});

	it("resolves as decided by default, or as expired", () => {
		resolveApprovalWaiting("o", "apply", "a");
		resolveApprovalWaiting("o", "access_change", "c", "expired");
		expect(vi.mocked(resolveAlertSafe).mock.calls).toEqual([
			["o", APPROVAL_WAITING_KEY, "approval:a", "auto"],
			["o", APPROVAL_WAITING_KEY, "access_change:c", "expired"],
		]);
	});
});
