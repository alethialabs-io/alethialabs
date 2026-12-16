// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R9 — Web Vitals in the lab (#9379, product-exercise spec §4.1 item 2, ceilings §4.7).
//
// On each route, in BOTH themes: load the page with the CPU throttled 4× through CDP, let it settle,
// make one scripted interaction, then read LCP, CLS, INP, FCP and TTFB from `web-vitals` in the page
// (`e2e/helpers/perf.ts`). Each theme is loaded `AUDIT_R9_RUNS` times (default 3, the §4.7 lab rule:
// "a lab metric is the median of 3 runs") and its MEDIAN is the theme's number; the route's number is
// the WORSE theme's median, so a dark-only regression cannot hide behind a light page.
//
// THE INTERACTION IS A KEYPRESS, NOT A CLICK. The spec names "the first enabled control R8 activates".
// R8 lives in the `audit-interaction` project because activating a control MUTATES — it opens dialogs,
// fires requests, navigates — and this pass runs in the read-only `audit` project, in an organisation
// other specs go on reading. One `Tab` is a real keyboard interaction (keydown → focus move → paint),
// so Event Timing measures it and INP has a sample, and it changes nothing. An INP of `null` therefore
// means "no interaction slower than the 16 ms Event Timing floor", and the evidence says so.
//
// WHAT IS SCORED. §4.7 has lab rows for LCP only (`lab-lcp-<class>`), so R9 PASSES when the route's
// LCP is within its class's ceiling. CLS, INP, FCP and TTFB are recorded as evidence beside it — the
// field rows (`field-*`) are measured from production RUM by PX-L8, not here.
//
// WHICH CEILING, AND WHEN A MISS FAILS THE TEST. The ceiling is the row's committed `ceiling` once the
// row is MEASURED, and its `target` while it is still PROPOSED (ruling D4: the first measurement
// commits min(target, 1.2 × measured)). The VERDICT is recorded either way, so a route over target
// reads FAIL in the scoreboard from the first run. The TEST fails only against a MEASURED row: before
// the first `--record` there is no committed ceiling to ratchet against (ruling D2: "browser ceilings
// ratchet in the release gate"), and a gate that went red on a number nobody had yet measured would be
// measuring the target, not the console.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import { finalizeLabVitals, LAB_VITALS, throttleCpu, type LabVitals } from "../helpers/perf";
import type { A11yTheme } from "../helpers/a11y";
import { repoRoot } from "./manifest";
import { applyTheme } from "./signals";

/** CPU slowdown R9 measures under (spec §4.1). */
export const R9_CPU_THROTTLE = 4;

/** Loads per theme; the theme's number is their median (§4.7 lab rule). */
export const R9_RUNS = Math.max(1, Number(process.env.AUDIT_R9_RUNS ?? 3));

/** The two themes R9 and R11 measure: dark first, light last, so the page is handed back in light. */
export const LAB_THEMES: readonly A11yTheme[] = ["dark", "light"];

/** One budget row of `apps/console/perf-budgets.yaml`, as far as R9 and R10 read it. */
export interface BudgetRow {
	id: string;
	status: string;
	target: number;
	ceiling: number | null;
	unit: string;
}

/** What R9 reads from the ceilings file: each route's class and the lab-LCP rows. */
export interface LabBudgets {
	routeClass: Map<string, string>;
	rows: Map<string, BudgetRow>;
}

let budgetsCache: LabBudgets | null = null;

/** A number or null out of an unknown record field — narrowed, never cast. */
function field(row: object, key: string): unknown {
	return key in row ? Reflect.get(row, key) : undefined;
}

/**
 * The ceilings file, read through its own parser (`scripts/exercise/lib/perf-budgets.mjs`) in a child
 * process — the parser is ESM and Playwright loads specs as CJS, the same reason `manifest.ts` shells
 * out. Raises when the file cannot be read: R9 with no budgets would score every route against nothing.
 */
export function loadLabBudgets(): LabBudgets {
	if (budgetsCache) return budgetsCache;
	const mod = path.join(repoRoot(), "scripts", "exercise", "lib", "perf-budgets.mjs");
	const raw = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { loadBudgets } from ${JSON.stringify(pathToFileURL(mod).href)}; process.stdout.write(JSON.stringify(loadBudgets()));`,
		],
		{ encoding: "utf8" },
	);
	const doc: unknown = JSON.parse(raw);
	if (typeof doc !== "object" || doc === null) throw new Error(`${mod} produced no document`);
	const budgets = field(doc, "budgets");
	const classes = field(doc, "route_classes");
	if (!Array.isArray(budgets) || !Array.isArray(classes)) {
		throw new Error("apps/console/perf-budgets.yaml has no `budgets` or no `route_classes` list — R9 has nothing to score against.");
	}
	const rows = new Map<string, BudgetRow>();
	for (const r of budgets) {
		if (typeof r !== "object" || r === null) continue;
		const id = field(r, "id");
		const target = field(r, "target");
		const ceiling = field(r, "ceiling");
		const status = field(r, "status");
		const unit = field(r, "unit");
		if (typeof id !== "string" || typeof target !== "number") continue;
		rows.set(id, {
			id,
			target,
			ceiling: typeof ceiling === "number" ? ceiling : null,
			status: typeof status === "string" ? status : "PROPOSED",
			unit: typeof unit === "string" ? unit : "",
		});
	}
	const routeClass = new Map<string, string>();
	for (const c of classes) {
		if (typeof c !== "object" || c === null) continue;
		const route = field(c, "route");
		const cls = field(c, "class");
		if (typeof route === "string" && typeof cls === "string") routeClass.set(route, cls);
	}
	budgetsCache = { routeClass, rows };
	return budgetsCache;
}

/** The ceiling a row holds a measurement to: the committed one once MEASURED, its target before. */
export function effectiveCeiling(row: BudgetRow): number {
	return row.status === "MEASURED" && row.ceiling !== null ? row.ceiling : row.target;
}

/** Median of a non-empty list (the lower middle for an even count). */
export function median(samples: readonly number[]): number {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.floor((sorted.length - 1) / 2)];
}

/** Wait for the page to stop changing, capped — the same shape as `routes.spec.ts`'s `settle`. */
export async function settleLab(page: Page): Promise<void> {
	await page.waitForLoadState("load").catch(() => {});
	await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
	await page.waitForTimeout(250);
}

/** One theme's runs and the median of each metric over them. */
export interface ThemeVitals {
	theme: A11yTheme;
	applied: boolean;
	runs: LabVitals[];
	median: Record<string, number | null>;
}

/** Everything R9 measured on one route. */
export interface RouteVitals {
	themes: ThemeVitals[];
	/** The LCP R9 scores: the worse theme's median, or null when a theme reported none. */
	lcp: number | null;
}

/** Per metric, the median over the runs that reported it, or null when none did. */
function medians(runs: readonly LabVitals[]): Record<string, number | null> {
	const out: Record<string, number | null> = {};
	for (const name of LAB_VITALS) {
		const values = runs.map((r) => r[name]).filter((v): v is number => v !== null);
		out[name] = values.length === 0 ? null : Number(median(values).toFixed(name === "CLS" ? 4 : 0));
	}
	return out;
}

/**
 * Measure R9 on `url`. The page must have `installLabVitals` applied and be on the console's origin
 * (the theme is stored in its localStorage before each theme's loads, so the first paint is already in
 * that theme). Leaves the page on the route, in light, at 1280 wide, unthrottled.
 */
export async function measureRouteVitals(page: Page, url: string): Promise<RouteVitals> {
	const themes: ThemeVitals[] = [];
	for (const theme of LAB_THEMES) {
		const applied = (await applyTheme(page, theme)).applied;
		const runs: LabVitals[] = [];
		const restore = await throttleCpu(page, R9_CPU_THROTTLE);
		try {
			for (let i = 0; i < R9_RUNS; i++) {
				await page.goto(url, { waitUntil: "domcontentloaded" });
				await settleLab(page);
				// One harmless keyboard interaction for INP — see the header.
				await page.keyboard.press("Tab").catch(() => {});
				await page.waitForTimeout(200);
				const read = await finalizeLabVitals(page);
				if (read !== null) runs.push(read);
			}
		} finally {
			await restore();
		}
		themes.push({ theme, applied, runs, median: medians(runs) });
	}
	// Hand the page back loaded, in the theme the audit starts every route in.
	await applyTheme(page, "light");
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await settleLab(page);
	const lcps = themes.map((t) => t.median.LCP);
	const lcp = lcps.some((v) => v === null) ? null : Math.max(...lcps.filter((v): v is number => v !== null));
	return { themes, lcp };
}

/** R9's verdict for one route, before it is recorded. */
export type R9Outcome =
	| { kind: "verdict"; pass: boolean; enforced: boolean; evidence: Record<string, unknown> }
	| { kind: "not-measured"; reason: string; evidence: Record<string, unknown> };

/**
 * Score a route's measured vitals against its class's lab-LCP row.
 *
 * NOT MEASURED — never PASS — when the route has no class, the class has no lab-LCP row, a theme did
 * not apply, or `web-vitals` reported no LCP: each is a claim about the run or the ledger, not the page.
 */
export function scoreR9(route: string, vitals: RouteVitals, budgets: LabBudgets): R9Outcome {
	const cls = budgets.routeClass.get(route);
	const evidence: Record<string, unknown> = {
		class: cls ?? null,
		cpuThrottle: R9_CPU_THROTTLE,
		runsPerTheme: R9_RUNS,
		lcp: vitals.lcp,
		themes: vitals.themes.map((t) => ({ theme: t.theme, applied: t.applied, median: t.median, runs: t.runs.length })),
	};
	if (cls === undefined) {
		return { kind: "not-measured", reason: "the route has no class in apps/console/perf-budgets.yaml route_classes", evidence };
	}
	const row = budgets.rows.get(`lab-lcp-${cls}`);
	if (row === undefined) {
		return { kind: "not-measured", reason: `perf-budgets.yaml has no lab-lcp-${cls} row for this route's class`, evidence };
	}
	const unapplied = vitals.themes.filter((t) => !t.applied).map((t) => t.theme);
	if (unapplied.length > 0) {
		return { kind: "not-measured", reason: `the ${unapplied.join(" and ")} theme did not apply, so its loads measured the other paint`, evidence };
	}
	if (vitals.lcp === null) {
		return { kind: "not-measured", reason: "web-vitals reported no LCP in at least one theme", evidence };
	}
	const ceiling = effectiveCeiling(row);
	return {
		kind: "verdict",
		pass: vitals.lcp <= ceiling,
		enforced: row.status === "MEASURED",
		evidence: { ...evidence, budget: row.id, status: row.status, ceilingMs: ceiling },
	};
}
