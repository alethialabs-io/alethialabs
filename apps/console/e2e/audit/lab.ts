// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R9 and R11 for one route, recorded into a spec's own report — shared by `vitals.spec.ts` (the private
// routes, signed in) and `public.spec.ts` (the public routes, signed out), so both surfaces are scored
// by one procedure and neither can drift from the other.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { installLabVitals } from "../helpers/perf";
import type { Report } from "./report";
import { measureRouteVisual } from "./visual";
import { loadLabBudgets, measureRouteVitals, scoreR9, settleLab } from "./vitals";

/**
 * Measure and record R9 and R11 for `route` at `url`, then assert what is enforceable: an R11 shot that
 * no longer matches its committed baseline, and an R9 LCP over a MEASURED class ceiling (see
 * `vitals.ts` for why a PROPOSED row records its verdict but asserts nothing).
 *
 * @param runStrings  values this run generated that a page may print — masked out of every shot
 */
export async function recordLab(
	page: Page,
	report: Report,
	route: { route: string; isRedirectOnly: boolean },
	url: string,
	runStrings: readonly string[],
): Promise<void> {
	await installLabVitals(page);
	// The warm-up: puts the page on the console's origin (the themes are stored in its localStorage),
	// and keeps a first-hit compile or cold cache out of every sample below.
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await settleLab(page);

	// ── R11 ───────────────────────────────────────────────────────────────────────────────────
	let r11Failed: string | null = null;
	if (route.isRedirectOnly) {
		report.record({ route: route.route, url, predicate: "R11", verdict: "N/A", reason: "redirect-only" });
	} else {
		const visual = await measureRouteVisual(page, route.route, url, runStrings);
		if (visual.kind === "not-measured") {
			report.notMeasured({ route: route.route, url, predicate: "R11", reason: visual.reason, evidence: visual.evidence });
		} else {
			report.record({ route: route.route, url, predicate: "R11", verdict: visual.pass ? "PASS" : "FAIL", evidence: visual.evidence });
			if (!visual.pass) {
				r11Failed = visual.evidence
					.filter((s) => s.status !== "match")
					.map((s) => `${s.file} ${s.status}${s.diffRatio === null ? "" : ` (${(s.diffRatio * 100).toFixed(2)}% of pixels)`}`)
					.join(", ");
			}
		}
	}

	// ── R9 ────────────────────────────────────────────────────────────────────────────────────
	const vitals = await measureRouteVitals(page, url);
	const r9 = scoreR9(route.route, vitals, loadLabBudgets());
	let r9Failed: string | null = null;
	if (r9.kind === "not-measured") {
		report.notMeasured({ route: route.route, url, predicate: "R9", reason: r9.reason, evidence: r9.evidence });
	} else {
		report.record({ route: route.route, url, predicate: "R9", verdict: r9.pass ? "PASS" : "FAIL", evidence: r9.evidence });
		if (!r9.pass && r9.enforced) r9Failed = `LCP ${vitals.lcp}ms over the committed ${String(r9.evidence.budget)} ceiling ${String(r9.evidence.ceilingMs)}ms`;
	}

	// A withheld predicate asserts nothing — the same rule `routes.spec.ts` applies.
	const withheld = report.withheld();
	if (!withheld.has("R11")) {
		expect.soft(r11Failed, `R11 ${route.route}: a shot no longer matches its committed baseline (renders in test-results/ui-audit-screenshots/)`).toBeNull();
	}
	if (!withheld.has("R9")) {
		expect.soft(r9Failed, `R9 ${route.route}: lab LCP over its class's committed ceiling (4x CPU)`).toBeNull();
	}
}

/**
 * Every route a spec's report has a record for — this worker's buffer, plus what an EARLIER worker of
 * the same run already wrote to `filename` (a timed-out test restarts the worker, and its buffer goes
 * with it; `report.write` merges on the same `runKey`, and so does this).
 */
export function routesRecorded(report: Report, filename: string, runKey: string): Set<string> {
	const routes = new Set(report.all().map((r) => r.route));
	const file = path.join(process.cwd(), "test-results", filename);
	if (!existsSync(file)) return routes;
	const prior: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (typeof prior !== "object" || prior === null || !("runKey" in prior) || prior.runKey !== runKey) return routes;
	if (!("records" in prior) || !Array.isArray(prior.records)) return routes;
	for (const r of prior.records) {
		if (typeof r === "object" && r !== null && "route" in r && typeof r.route === "string") routes.add(r.route);
	}
	return routes;
}
