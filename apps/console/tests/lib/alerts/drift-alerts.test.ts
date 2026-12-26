// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/drift-alerts.ts: infrastructure drift and delivery drift are two conditions of one
// signal; a drifted scan raises its condition, a clean one resolves it, a silent one leaves it.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { applyDriftScan, DRIFT_KEY } from "@/lib/alerts/drift-alerts";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";

const base = { orgId: "o", projectId: "p", environmentId: "e", jobId: "j" };

beforeEach(() => vi.clearAllMocks());

describe("applyDriftScan", () => {
	it("infra drift raises on the environment, naming how many resources drifted", () => {
		applyDriftScan({ ...base, infra: { inSync: false, drifted: 3 } });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			DRIFT_KEY,
			expect.objectContaining({
				title: "Infrastructure drift detected",
				summary: expect.stringContaining("3 resources"),
				subject_key: "env:e",
				environment_id: "e",
			}),
		);
		expect(resolveAlertSafe).not.toHaveBeenCalled();
	});

	it("an in-sync scan resolves infra drift", () => {
		applyDriftScan({ ...base, infra: { inSync: true, drifted: 0 } });
		expect(resolveAlertSafe).toHaveBeenCalledWith("o", DRIFT_KEY, "env:e");
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});

	it("OutOfSync raises delivery drift apart from infra drift; Synced resolves it", () => {
		applyDriftScan({ ...base, infra: { inSync: true, drifted: 0 }, deliverySync: "OutOfSync" });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			DRIFT_KEY,
			expect.objectContaining({ title: "Delivery drift detected", subject_key: "delivery:e" }),
		);
		vi.clearAllMocks();
		applyDriftScan({ ...base, deliverySync: "Synced" });
		expect(resolveAlertSafe).toHaveBeenCalledWith("o", DRIFT_KEY, "delivery:e");
	});

	it("a scan that says nothing about a condition, or an Unknown sync, leaves it as it is", () => {
		applyDriftScan({ ...base });
		applyDriftScan({ ...base, deliverySync: "Unknown" });
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(resolveAlertSafe).not.toHaveBeenCalled();
	});
});
