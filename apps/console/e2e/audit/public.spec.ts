// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SIGNED-OUT pass (#9379, product-exercise spec §4.1 item 1): every PUBLIC route —
// `consoleRoutes({ scope: "public" })`, the complement of the private set over the seam's one walk —
// visited with no session, the way a visitor arrives. Written to `test-results/ui-audit-public.json`,
// the `public` section of `apps/console/scripts/audit-report.mjs`.
//
// WHAT IT SCORES: R1 (overflow at four widths), R5 (axe, both themes), R6 (console errors and failed
// requests), R7 (interactive within budget), R9 (lab Web Vitals) and R11 (visual baselines) — the
// rendered-integrity predicates that ask nothing of an organisation. The S/T/H/F families are about
// the signed-in shell and its lists, and family B needs an organisation's reads to hold; none of those
// is measured here, and the report says so rather than scoring them.
//
// THE PARAMETERISED PUBLIC ROUTES. `/gift/[code]` and `/pass/[code]` are visited with a code that does
// not exist — the refusal screen is the page a visitor with a stale link meets, and seeding a real
// code would not change what the release gate sees: `loadRedeemView` answers not found on any
// deployment that is not hosted, which the gate's console is not. `/redeem` is the same: its page calls
// `notFound()` unless `deploymentMode()` is hosted (#8003). Those three are `HOSTED_ONLY`, and a 404 on
// one of them is NOT MEASURED, with that as its reason: every predicate would otherwise be measured
// against the not-found page, which is not the page anybody asked about. Any other failed document —
// a 404 on any other route included — is measured, and fails R6. The query-driven routes (`/invites/accept`, `/auth/oauth/consent`, the four `step-up` pages) are visited bare, as a
// signed-out person following an expired or hand-typed link would; where one redirects, the evidence
// names where it landed.

import { expect, test, type Page } from "@playwright/test";
import { requireAxe } from "../helpers/a11y";
import { recordLab, routesRecorded } from "./lab";
import { consoleRoutes, type RouteRecord } from "./manifest";
import { AUDIT_VIEWPORT_HEIGHT, measurementControl, measurePage, R1_WIDTHS, type PageMeasurement } from "./predicates";
import { createReport, type PredicateId } from "./report";
import { attachSignals, p95, r6Failures, R7_BUDGET_MS, scanRouteThemes } from "./signals";
import { describeTypeface, readInterfaceTypeface } from "./typeface";
import { loadLabBudgets, settleLab } from "./vitals";

const manifest = consoleRoutes({ scope: "public" });
const report = createReport();

/** A run of the public pass: no organisation to key on, so the CI run is the key. */
const RUN_KEY = `public:${process.env.GITHUB_RUN_ID ?? "local"}:${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`;
const ARTIFACT = "ui-audit-public.json";

/** The predicates this pass scores, in the order it records them. */
const PUBLIC_PREDICATES: readonly PredicateId[] = ["R1", "R6", "R5", "R7", "R11", "R9"];

/** A code no gift or guest pass carries — the stale-link screen. */
const NO_SUCH_CODE = "audit-no-such-code";

// Signed out: no cookies, no stored origin state. The project's persona is exactly what this pass is not.
test.use({ storageState: { cookies: [], origins: [] } });

test.beforeAll(async ({ browser }) => {
	await requireAxe();
	loadLabBudgets();
	// R1's positive control, as in `routes.spec.ts`: a predicate that no longer fires is withheld.
	const context = await browser.newContext();
	const page = await context.newPage();
	try {
		const control = await measurementControl(page);
		if (control.broken.includes("R1")) report.withhold(["R1"], `positive control failed: ${control.lines.join("; ")}`);
	} finally {
		await context.close();
	}
});

test.afterAll(() => {
	console.log(`ui-audit: ${report.write(RUN_KEY, ARTIFACT)}`);
});

/** Public pages that exist only on a hosted deployment: each answers 404 on a self-managed console. */
const HOSTED_ONLY: ReadonlySet<string> = new Set(["/gift/[code]", "/pass/[code]", "/redeem"]);

/** The concrete path for a public route; raises on a parameter this pass does not know. */
function materializePublic(route: RouteRecord): string {
	let url = route.route;
	for (const p of route.params) {
		if (p.name !== "code") {
			throw new Error(`cannot materialise ${route.route}: no value for "${p.segment}" — teach e2e/audit/public.spec.ts how to resolve it.`);
		}
		url = url.replace(p.segment, NO_SUCH_CODE);
	}
	return url;
}

/** Load at every R1 width; the first load is R7's warm-up. `status` is the last document response's. */
async function loadWidths(page: Page, url: string): Promise<{ status: number; measurements: PageMeasurement[]; interactiveMs: number[] }> {
	const measurements: PageMeasurement[] = [];
	const interactiveMs: number[] = [];
	let status = 0;
	for (const width of R1_WIDTHS) {
		await page.setViewportSize({ width, height: AUDIT_VIEWPORT_HEIGHT });
		const started = Date.now();
		const response = await page.goto(url, { waitUntil: "domcontentloaded" });
		status = response?.status() ?? 0;
		await page.waitForLoadState("load").catch(() => {});
		interactiveMs.push(Date.now() - started);
		await settleLab(page);
		measurements.push(await measurePage(page, width));
	}
	return { status, measurements, interactiveMs };
}

/** Audit one public route, signed out. Every verdict is recorded before anything is asserted. */
async function auditPublicRoute(page: Page, route: RouteRecord): Promise<void> {
	const url = materializePublic(route);
	const signals = attachSignals(page);
	const { status, measurements, interactiveMs } = await loadWidths(page, url);
	const landedOn = new URL(page.url()).pathname;

	// ONLY a 404 on a HOSTED_ONLY route is withheld: that is the page answering "not on this
	// deployment", a fact about the gate's console. Any other failed document — a 500 on `/login`, a
	// 404 on `/start` — is measured like every load, and R6 FAILS on it: withholding it would hide the
	// one failure a visitor is guaranteed to see. (#9441's first run found `/redeem` as an R6 FAIL —
	// a correct 404 on a self-managed console, which is what put it on this list.)
	if (status === 404 && HOSTED_ONLY.has(route.route)) {
		const reason = "the document answered 404 — a hosted-only page (/gift, /pass, /redeem) is not found on a self-managed console like the gate's";
		for (const predicate of PUBLIC_PREDICATES) report.notMeasured({ route: route.route, url, predicate, reason, evidence: { landedOn, status } });
		return;
	}

	// ── R1 ────────────────────────────────────────────────────────────────────────────────────
	const overflowing = measurements.filter((m) => m.overflow.scrollWidth > m.overflow.clientWidth + 1);
	if (route.isRedirectOnly) {
		report.record({ route: route.route, url, predicate: "R1", verdict: "N/A", reason: "redirect-only" });
	} else {
		report.record({
			route: route.route,
			url,
			predicate: "R1",
			verdict: overflowing.length === 0 ? "PASS" : "FAIL",
			evidence: measurements.map((m) => ({ width: m.width, ...m.overflow })),
		});
	}

	// ── R6 (before R5, for the reason routes.spec.ts gives: it is a predicate about the LOAD) ─────
	const r6 = r6Failures(signals);
	report.record({ route: route.route, url, predicate: "R6", verdict: r6.length === 0 ? "PASS" : "FAIL", evidence: r6.slice(0, 10) });

	// ── R5 ────────────────────────────────────────────────────────────────────────────────────
	await page.setViewportSize({ width: 1280, height: AUDIT_VIEWPORT_HEIGHT });
	const { violations, themes } = await scanRouteThemes(page);
	const themesApplied = themes.every((t) => t.applied);
	const paintsMoved = new Set(themes.map((t) => t.background)).size === themes.length;
	report.record({
		route: route.route,
		url,
		predicate: "R5",
		verdict: violations.length === 0 && themesApplied && paintsMoved ? "PASS" : "FAIL",
		evidence: { themes, violations },
	});

	// ── R7 ────────────────────────────────────────────────────────────────────────────────────
	const budgeted = interactiveMs.slice(1);
	const measuredP95 = p95(budgeted);
	report.record({
		route: route.route,
		url,
		predicate: "R7",
		verdict: measuredP95 <= R7_BUDGET_MS ? "PASS" : "FAIL",
		evidence: { samples: interactiveMs, warmUpExcluded: interactiveMs[0], measuredTo: "load", p95: measuredP95, budgetMs: R7_BUDGET_MS, landedOn },
	});

	// ── R11, R9 ───────────────────────────────────────────────────────────────────────────────
	await recordLab(page, report, route, url, [NO_SUCH_CODE]);

	// ── The assertions (soft, and never for a withheld predicate) ──────────────────────────────
	const withheld = report.withheld();
	if (!withheld.has("R1")) {
		expect.soft(
			overflowing.map((m) => ({ width: m.width, by: m.overflow.scrollWidth - m.overflow.clientWidth, offenders: m.overflow.offenders })),
			`R1 ${route.route} (landed on ${landedOn}): horizontal overflow`,
		).toEqual([]);
	}
	expect.soft(r6, `R6 ${route.route}: console errors / failed requests, signed out`).toEqual([]);
	expect.soft(violations, `R5 ${route.route}: serious/critical axe violations, signed out`).toEqual([]);
	expect.soft(themes.filter((t) => !t.applied).map((t) => t.theme), `R5 ${route.route}: a theme never applied`).toEqual([]);
	expect.soft(measuredP95, `R7 ${route.route}: p95 interactive ${measuredP95}ms (warm-up ${interactiveMs[0]}ms excluded)`).toBeLessThanOrEqual(R7_BUDGET_MS);
}

test.describe("the public routes · signed out", () => {
	for (const route of manifest.routes) {
		test(`${route.route}`, async ({ page }) => {
			await auditPublicRoute(page, route);
		});
	}
});

test("the signed-out pass measured every public route the manifest names", () => {
	expect(manifest.routes.length, "the public manifest is empty — a broken scan, not a console with no public pages").toBeGreaterThan(0);
	const covered = routesRecorded(report, ARTIFACT, RUN_KEY);
	expect(manifest.routes.filter((r) => !covered.has(r.route)).map((r) => r.route)).toEqual([]);
});

// The signed-out face of GLOBAL-1 (see routes.spec.ts): /login is the first page a visitor reads, and
// it shipped in the system font too. The positive control lives in routes.spec.ts.
test("the sign-in page is set in Geist", async ({ page }) => {
	await page.goto("/login", { waitUntil: "domcontentloaded" });
	await settleLab(page);
	const reading = await readInterfaceTypeface(page);
	expect(reading.ok, `/login is not in the brand face — ${describeTypeface(reading)}`).toBe(true);
});
