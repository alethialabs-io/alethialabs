// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/connection-alerts.ts: an account that was connected and verifies degraded (warning) or
// disconnected (critical) raises "Cloud account failing"; a connected verify resolves it; a first
// connect that fails raises nothing.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { applyConnectionVerify, CLOUD_CONNECTION_FAILING_KEY } from "@/lib/alerts/connection-alerts";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";

const base = { orgId: "o", identityId: "ci", provider: "aws" };

beforeEach(() => vi.clearAllMocks());

describe("applyConnectionVerify", () => {
	it("disconnected after connected raises critical with the verify's error", () => {
		applyConnectionVerify({ ...base, wasConnected: true, status: "disconnected", error: "AccessDenied" });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			CLOUD_CONNECTION_FAILING_KEY,
			expect.objectContaining({
				severity: "critical",
				summary: "AccessDenied",
				connection_id: "ci",
				subject_key: "connection:ci",
			}),
		);
	});

	it("degraded raises a warning naming the missing permissions", () => {
		applyConnectionVerify({
			...base,
			wasConnected: true,
			status: "degraded",
			missingPermissions: ["a", "b", "c", "d", "e", "f", "g"],
		});
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			CLOUD_CONNECTION_FAILING_KEY,
			expect.objectContaining({ severity: "warning", summary: "Missing: a, b, c, d, e and 2 more." }),
		);
	});

	it("a first connect that fails raises nothing", () => {
		applyConnectionVerify({ ...base, wasConnected: false, status: "disconnected" });
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("a connected verify resolves the account's alert", () => {
		applyConnectionVerify({ ...base, wasConnected: false, status: "connected" });
		expect(resolveAlertSafe).toHaveBeenCalledWith("o", CLOUD_CONNECTION_FAILING_KEY, "connection:ci");
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});
});
