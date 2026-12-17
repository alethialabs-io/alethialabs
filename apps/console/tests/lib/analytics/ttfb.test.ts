// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The TTFB reporter (#9528): what it measures from a PerformanceNavigationTiming entry, the event it
// sends (the shape scripts/exercise/rum-read.mjs reads), and that one document sends one sample.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type NavigationTimingLike,
	type TtfbEnvironment,
	navigationTtfb,
	reportNavigationTtfb,
	resetTtfbReportForTests,
	ttfbEvent,
	ttfbRating,
} from "@/lib/analytics/ttfb";

/** A fake page whose navigation entry, clock and pathname the case chooses. */
function env(entry: NavigationTimingLike | undefined, now = 10_000, pathname = "/acme/shop/jobs"): TtfbEnvironment {
	return { navigationEntry: () => entry, now: () => now, pathname: () => pathname };
}

beforeEach(() => resetTtfbReportForTests());

describe("navigationTtfb", () => {
	it("is responseStart for an ordinary navigation", () => {
		expect(navigationTtfb({ responseStart: 312.4, type: "navigate" }, 5000)).toBe(312.4);
	});

	it("subtracts activationStart for a prerendered page", () => {
		expect(navigationTtfb({ responseStart: 300, activationStart: 200, type: "prerender" }, 5000)).toBe(100);
	});

	it("clamps at zero when activation came after the response", () => {
		expect(navigationTtfb({ responseStart: 300, activationStart: 900, type: "prerender" }, 5000)).toBe(0);
	});

	it("has no value without an entry, with a zero responseStart, or with one in the future", () => {
		expect(navigationTtfb(undefined, 5000)).toBeNull();
		expect(navigationTtfb({ responseStart: 0, type: "navigate" }, 5000)).toBeNull();
		expect(navigationTtfb({ responseStart: 6000, type: "navigate" }, 5000)).toBeNull();
		expect(navigationTtfb({ responseStart: Number.NaN, type: "navigate" }, 5000)).toBeNull();
	});
});

describe("ttfbRating", () => {
	it("uses web.dev's 800 / 1800 ms bands", () => {
		expect(ttfbRating(800)).toBe("good");
		expect(ttfbRating(801)).toBe("needs-improvement");
		expect(ttfbRating(1800)).toBe("needs-improvement");
		expect(ttfbRating(1801)).toBe("poor");
	});
});

describe("ttfbEvent", () => {
	it("is the web_vitals shape the RUM reader reads: metric, whole ms, route", () => {
		expect(ttfbEvent({ responseStart: 912.6, type: "reload" }, 5000, "/acme/~/jobs")).toEqual({
			metric: "TTFB",
			value: 913,
			rating: "needs-improvement",
			route: "/acme/~/jobs",
			navigationType: "reload",
		});
	});

	it("is null when there is nothing to measure", () => {
		expect(ttfbEvent(undefined, 5000, "/")).toBeNull();
	});
});

describe("reportNavigationTtfb", () => {
	it("captures one web_vitals TTFB event with the route", () => {
		const capture = vi.fn();
		expect(reportNavigationTtfb(capture, env({ responseStart: 240, type: "navigate" }))).toBe(true);
		expect(capture).toHaveBeenCalledOnce();
		expect(capture).toHaveBeenCalledWith("web_vitals", expect.objectContaining({ metric: "TTFB", value: 240, route: "/acme/shop/jobs" }));
	});

	it("sends once per document even when called again", () => {
		const capture = vi.fn();
		reportNavigationTtfb(capture, env({ responseStart: 240, type: "navigate" }));
		expect(reportNavigationTtfb(capture, env({ responseStart: 240, type: "navigate" }))).toBe(false);
		expect(capture).toHaveBeenCalledOnce();
	});

	it("sends nothing, and stays armed, when the browser has no value", () => {
		const capture = vi.fn();
		expect(reportNavigationTtfb(capture, env(undefined))).toBe(false);
		expect(capture).not.toHaveBeenCalled();
		expect(reportNavigationTtfb(capture, env({ responseStart: 50, type: "navigate" }))).toBe(true);
	});

	it("never throws when capture throws", () => {
		const capture = vi.fn(() => {
			throw new Error("network");
		});
		expect(() => reportNavigationTtfb(capture, env({ responseStart: 50, type: "navigate" }))).not.toThrow();
	});

	it("reads the real browser entry without throwing in jsdom", () => {
		const capture = vi.fn();
		expect(() => reportNavigationTtfb(capture)).not.toThrow();
	});
});
