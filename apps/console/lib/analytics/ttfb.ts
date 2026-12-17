// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Time to First Byte for PostHog (#9528). PostHog's own web-vitals capture (`capture_performance:
// { web_vitals: true }`) measures LCP, INP, CLS and FCP and never TTFB, so production had no field
// TTFB at all. This reads it from the document's PerformanceNavigationTiming entry and sends it as
// the console's own `web_vitals` event — the shape components/analytics/web-vitals.tsx already
// sends on the Umami path, and the shape scripts/exercise/rum-read.mjs reads into its field-ttfb row:
// `metric: "TTFB"`, `value` in whole milliseconds, `route` the pathname.
//
// ONE SAMPLE PER DOCUMENT NAVIGATION. A client-side route change fetches no document, so it has no
// navigation entry and no TTFB; only a full load (or reload, or back/forward from the network) does.
// The measurement follows the web-vitals library: responseStart minus activationStart (non-zero only
// for a prerendered page that was later shown), clamped at zero, and discarded when responseStart is
// zero or lies in the future — the browser's way of saying it has no value.
//
// CONSENT. Nothing here decides whether to send. It is called only from AnalyticsProvider's PostHog
// effect, after `posthog.opt_in_capturing()`, which itself runs only while `analyticsAllowed`.

import type { AnalyticsProps } from "./track";

/** The fields of a PerformanceNavigationTiming entry this reads. */
export interface NavigationTimingLike {
	responseStart: number;
	activationStart?: number;
	type: string;
}

/** What `reportNavigationTtfb` needs from the page — the real `performance` and `location` in a browser. */
export interface TtfbEnvironment {
	navigationEntry: () => NavigationTimingLike | undefined;
	now: () => number;
	pathname: () => string;
}

/** web.dev's TTFB thresholds (ms): good at or under 800, poor above 1800. */
const GOOD_MS = 800;
const POOR_MS = 1800;

/** The TTFB in milliseconds for a navigation entry, or null when the browser has no value for it. */
export function navigationTtfb(entry: NavigationTimingLike | undefined, now: number): number | null {
	if (!entry) return null;
	const { responseStart } = entry;
	if (!Number.isFinite(responseStart) || responseStart <= 0 || responseStart > now) return null;
	const activation = entry.activationStart ?? 0;
	return Math.max(responseStart - (Number.isFinite(activation) ? activation : 0), 0);
}

/** The web-vitals rating band for a TTFB in milliseconds. */
export function ttfbRating(ms: number): "good" | "needs-improvement" | "poor" {
	if (ms <= GOOD_MS) return "good";
	return ms <= POOR_MS ? "needs-improvement" : "poor";
}

/** The `web_vitals` event properties for a navigation's TTFB, or null when there is nothing to send. */
export function ttfbEvent(entry: NavigationTimingLike | undefined, now: number, pathname: string): AnalyticsProps | null {
	const ms = navigationTtfb(entry, now);
	if (ms === null || !entry) return null;
	const value = Math.round(ms);
	return { metric: "TTFB", value, rating: ttfbRating(value), route: pathname, navigationType: entry.type };
}

/** Read the current document's navigation entry from the browser, narrowed without a cast. */
function browserNavigationEntry(): NavigationTimingLike | undefined {
	if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return undefined;
	const entry: PerformanceEntry | undefined = performance.getEntriesByType("navigation")[0];
	if (!entry || !("responseStart" in entry) || typeof entry.responseStart !== "number") return undefined;
	const type = "type" in entry && typeof entry.type === "string" ? entry.type : "navigate";
	const activationStart = "activationStart" in entry && typeof entry.activationStart === "number" ? entry.activationStart : undefined;
	return { responseStart: entry.responseStart, activationStart, type };
}

/** The real browser environment. */
const browserTtfbEnvironment: TtfbEnvironment = {
	navigationEntry: browserNavigationEntry,
	now: () => performance.now(),
	pathname: () => window.location.pathname,
};

let reported = false;

/**
 * Send this document's TTFB once through `capture` (PostHog's). A second call in the same document —
 * consent withdrawn and given again, a re-render of the provider — sends nothing, so one navigation is
 * one sample. Returns whether it sent. Never throws: analytics must not break the app.
 */
export function reportNavigationTtfb(
	capture: (event: "web_vitals", props: AnalyticsProps) => void,
	env: TtfbEnvironment = browserTtfbEnvironment,
): boolean {
	if (reported) return false;
	try {
		const props = ttfbEvent(env.navigationEntry(), env.now(), env.pathname());
		if (props === null) return false;
		reported = true;
		capture("web_vitals", props);
		return true;
	} catch {
		return false;
	}
}

/** Test seam: forget that this document already reported. */
export function resetTtfbReportForTests(): void {
	reported = false;
}
