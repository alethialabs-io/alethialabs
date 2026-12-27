// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/attempts.ts: the retry schedule, the redacted excerpt and the status an error carries.

import { describe, expect, it } from "vitest";
import { RETRY_DELAYS_MS, requestExcerpt, retryDelayMs, statusOf } from "@/lib/alerts/attempts";
import { DestinationHttpError } from "@/lib/alerts/channels/types";

describe("the retry schedule", () => {
	it("five attempts span about 30 minutes", () => {
		const total = RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
		expect(RETRY_DELAYS_MS).toHaveLength(4);
		expect(total).toBe(30 * 60_000);
	});

	it("waits 1, 3, 8 and 18 minutes, and holds the last step past the schedule", () => {
		expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([60_000, 180_000, 480_000, 1_080_000]);
		expect(retryDelayMs(9)).toBe(1_080_000);
		expect(retryDelayMs(0)).toBe(60_000);
	});
});

describe("requestExcerpt", () => {
	it("names the type, the event and the title, and nothing else", () => {
		expect(requestExcerpt("pagerduty", "system.deploy.failed", "Deploy failed: web")).toBe(
			"pagerduty system.deploy.failed: Deploy failed: web",
		);
	});

	it("is cut to 200 characters", () => {
		const line = requestExcerpt("webhook", "system.deploy.failed", "x".repeat(500));
		expect(line).toHaveLength(200);
		expect(line.endsWith("…")).toBe(true);
	});
});

describe("statusOf", () => {
	it("reads the status of a destination's HTTP answer, and nothing from any other error", () => {
		expect(statusOf(new DestinationHttpError("Mattermost", 429, "Too Many Requests"))).toBe(429);
		expect(statusOf(new Error("socket hang up"))).toBeNull();
		expect(statusOf("text")).toBeNull();
	});
});
