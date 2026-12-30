// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// F8–F10 — THE LIVE PASS OVER THE FILTER STANDARD (#4278). One test per manifest route.
//
// `filters.ts` holds the measurement and states what it can and cannot see; read its header before
// reading a score off this suite. This file owns the subject set, the seeding, the route loop and
// the recording.
//
// ── THE SUBJECT SET IS DERIVED, AND IT IS THE STATIC HALF'S ─────────────────────────────────────
//
// Which routes are list pages, which surfaces each owns and which URL params each surface writes all
// come from `apps/console/scripts/audit-report.mjs --filter-surfaces` — the same `ownedSurfaces()`
// join F1–F6 are scored through, and `check-filter-standard.mjs`'s reading of each surface's
// `useFilterUrlSync` call. Nothing here is typed per page. A route that owns no surface is N/A
// `not-a-list-page` without being visited, which is structural exactly as RUBRIC.md requires.
//
// ── IT WRITES INTO `ui-audit-interaction.json`, NEXT TO R8, AND POOLS NOTHING ───────────────────
//
// This spec keeps its OWN `createReport()` and writes under the run's org slug. `report.ts`'s
// `write()` merges records that share a run key, keyed on (route, predicate), and `inert.spec.ts`
// writes R8 under the same org's slug into the same file — two disjoint predicate sets about one
// organisation, joined by `audit-report.mjs` as the `interaction` section.
//
// ── EVERY ROW IT SEEDS IT DELETES, BUT TWO ──────────────────────────────────────────────────────
//
// `inert.spec.ts` runs after this file in the same project and org, and counts the controls each
// list renders; `afterAll` removes exactly what `seedFilterFixtures()` wrote. The two activity events
// are the exception: `authz_activity_log` refuses a DELETE outside its retention GC, so they stay in
// the run's org. `seed-filters.ts` says why they are written anyway. (In the release gate the two
// files run in separate slots with separate databases, so there the question does not arise.)

import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

import { closeDb } from "../helpers/db";
import { cleanFilterFixtures, SEEDED_ROUTES, seedFilterFixtures, type FilterFixtures } from "../helpers/seed-filters";
import { materialize, resolveOrgSlug, resolveOwner, type AuditContext } from "./context";
import { filtersControl, measureRoute, MIN_ROWS, subjectSet, type FilterRoute, type Outcome } from "./filters";
import { consoleRoutes } from "./manifest";
import { createReport } from "./report";

/** The known-PASS surface the first real run is read against (RUBRIC.md, family F). */
const KNOWN_PASS_ROUTE = "/[org]/~/jobs";

/** See the ⚠ below. Raise from the first real run; a fall is a finding. */
const MIN_MEASURED = 1;

const ARTIFACT = "ui-audit-interaction.json";

const manifest = consoleRoutes();
const subject = subjectSet();
const report = createReport();
const ctx: AuditContext = { orgSlug: "", owner: { userId: "", orgId: "" } };
let fixtures: FilterFixtures | null = null;

/** The subject record for a manifest route. RAISES on a route the two seams disagree about. */
function subjectFor(route: string): FilterRoute {
	const found = subject.routes.find((r) => r.route === route);
	if (found === undefined) {
		throw new Error(`${route} is in the route manifest and not in the filter-surface subject set — the two seams have drifted apart, and a route neither can see would be scored by neither.`);
	}
	return found;
}

/** Record one predicate's outcome for one route through the report's own rules. */
function recordOutcome(route: string, url: string, predicate: "F8" | "F9" | "F10", outcome: Outcome): void {
	if (outcome.kind === "verdict") report.record({ route, url, predicate, verdict: outcome.verdict, evidence: outcome.evidence });
	else if (outcome.kind === "na") report.record({ route, url, predicate, verdict: "N/A", reason: outcome.reason });
	else report.notMeasured({ route, url, predicate, reason: outcome.reason, evidence: outcome.evidence });
}

/**
 * Routes whose module closure owns a filter surface the page does NOT draw. The subject set is static:
 * `/[org]/~/jobs/[id]` imports the same `JobsClient` as the list, so it is credited the list's bar,
 * but the job as a page (Jobs final design §1, "Open as a page") collapses the list to a 56px rail
 * with no toolbar. Each entry is CHECKED on every run, not believed: the page is visited and must
 * draw no filter control in `main`, or it is measured like any other route.
 */
const UNDRAWN_BAR: Readonly<Record<string, string>> = {
	"/[org]/~/jobs/[id]": "the job as a page: the list is a rail and no filter bar is drawn",
};

/** Whether the page at `url` draws any filter control (search, facet, range) in `main`. */
async function drawsFilterBar(page: Page, url: string): Promise<boolean> {
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await page.locator("main [data-list-item]").first().waitFor({ state: "attached", timeout: 30_000 });
	const controls = page.locator('main [data-slot="filter-search"], main [data-slot="facet-filter"], main [data-slot="list-toolbar"]');
	return (await controls.count()) > 0;
}

/** Score one route: N/A without a visit when it owns no surface, otherwise measured. */
async function auditRoute(route: string, page: Page): Promise<void> {
	const owned = subjectFor(route);
	if (owned.surfaces.length === 0) {
		for (const id of ["F8", "F9", "F10"] as const) report.record({ route, url: route, predicate: id, verdict: "N/A", reason: "not-a-list-page" });
		return;
	}
	const record = manifest.routes.find((r) => r.route === route);
	let url: string;
	try {
		if (record === undefined) throw new Error("the route is not in the manifest");
		url = materialize(record, {
			...ctx,
			projectSlug: fixtures?.project.slug,
			jobId: fixtures?.jobIds[0],
			clusterId: fixtures?.clusterIds[0],
		});
	} catch (err) {
		const reason = `the route could not be materialised: ${err instanceof Error ? err.message : String(err)}`;
		for (const id of ["F8", "F9", "F10"] as const) report.notMeasured({ route, url: route, predicate: id, reason });
		return;
	}
	const undrawn = UNDRAWN_BAR[route];
	if (undrawn !== undefined && !(await drawsFilterBar(page, url))) {
		for (const id of ["F8", "F9", "F10"] as const) report.record({ route, url, predicate: id, verdict: "N/A", reason: "not-a-list-page" });
		console.log(`${route}: N/A — ${undrawn} (checked at ${url})`);
		return;
	}
	const result = await measureRoute(page, url, owned.surfaces, () => page.context().newPage());
	recordOutcome(route, url, "F8", result.F8);
	recordOutcome(route, url, "F9", result.F9);
	recordOutcome(route, url, "F10", result.F10);
}

// ── the suite ───────────────────────────────────────────────────────────────────────────────────

test.beforeAll(async ({ browser }, testInfo) => {
	// The control drives four fixture bars end to end — measured at ~50 s on a laptop — before the
	// org is resolved and the rows seeded. The project's 120 s would be spent before a route ran.
	testInfo.setTimeout(300_000);
	// A CONTEXT, not `browser.newPage()`: a page made that way owns a context that refuses to open a
	// second page ("Please use browser.newContext()"), and F8's reload is a fresh tab in the SAME
	// context. Measured on the first CI run of this spec.
	const context = await browser.newContext();
	const page = await context.newPage();
	ctx.orgSlug = await resolveOrgSlug(page);
	ctx.owner = await resolveOwner(ctx.orgSlug);

	// THE POSITIVE CONTROL RUNS BEFORE A SINGLE ROUTE IS SCORED, and the run consults it: a red
	// control rewrites every later F8–F10 verdict to NOT MEASURED (#3804).
	const broken = await filtersControl(page);
	if (broken.length > 0) {
		report.withhold(["F8", "F9", "F10"], `F8–F10's positive control is red, so nothing it measures can be believed: ${broken.join(" · ")}`);
	}
	await context.close();

	fixtures = await seedFilterFixtures(ctx.owner);
});

for (const route of manifest.routes) {
	test(`F8–F10 ${route.route}`, async ({ page }) => {
		// One list route is a facet search over up to twelve openers, a fresh tab and a debounce
		// window; a page that is not a list is recorded without a visit and costs nothing.
		test.setTimeout(240_000);
		await auditRoute(route.route, page);
	});
}

test.afterAll(async () => {
	if (fixtures !== null) await cleanFilterFixtures(fixtures);
	fixtures = null;
	// A runKey of "" is a run whose `beforeAll` never resolved an org — see `inert.spec.ts`.
	if (ctx.orgSlug) report.write(ctx.orgSlug, ARTIFACT);
	await closeDb();
});

// ── the guard on this suite's own emptiness ─────────────────────────────────────────────────────
//
// ⚠ `MIN_MEASURED` is 1 on this first landing, for the reason `inert.spec.ts` gives about its own:
// the honest floor is the one the FIRST REAL RUN produces. The line this test prints is what the
// next reader raises it to; a later fall is the finding.

test("F8–F10 measured something — a column of NOT MEASURED is not a pass, and the known PASS passed", () => {
	// Read the MERGED file, not this worker's buffer: a worker restarted after a timeout holds only
	// the records made since. `write()` merges on the run key.
	const file = ctx.orgSlug ? report.write(ctx.orgSlug, ARTIFACT) : null;
	expect(file, "no org slug was resolved, so this run measured nothing and cannot be scored").not.toBeNull();
	if (file === null) return;
	const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
	const records = isRecordFile(parsed) ? parsed.records.filter((r) => ["F8", "F9", "F10"].includes(r.predicate)) : [];

	const lines: string[] = [];
	const problems: string[] = [];
	for (const id of ["F8", "F9", "F10"]) {
		const mine = records.filter((r) => r.predicate === id);
		const measured = mine.filter((r) => r.verdict === "PASS" || r.verdict === "FAIL");
		const notMeasured = mine.filter((r) => r.verdict === "NOT MEASURED");
		const na = mine.filter((r) => r.verdict === "N/A");
		lines.push(
			`${id}: ${measured.length} measured (${measured.filter((r) => r.verdict === "FAIL").length} FAIL), ${notMeasured.length} not measured, ${na.length} N/A ` +
				`= ${mine.length} of ${manifest.routes.length} routes`,
		);
		for (const r of notMeasured) lines.push(`  · ${r.route}: NOT MEASURED — ${r.reason}`);
		if (mine.length !== manifest.routes.length) problems.push(`${id} has ${mine.length} record(s) for ${manifest.routes.length} routes — a route recorded nowhere shrinks the denominator to fit the answer.`);
		if (measured.length < MIN_MEASURED) problems.push(`${id}: ${measured.length} route(s) produced a PASS or a FAIL, under the floor of ${MIN_MEASURED}.`);
	}
	// THE SEEDED ROUTES. `seed-filters.ts` writes a narrowing pair for each of these, so a NOT MEASURED
	// whose evidence shows the list ANSWERED — fewer than MIN_ROWS rows, or every counted option
	// covering every row — is that file's pair failing to reach the page, and is a problem here rather
	// than a column (#5471: the activity feeds sat NOT MEASURED because nothing seeded them, and their
	// rows came from whatever earlier specs did). A NOT MEASURED with no answered list (no count read,
	// still busy) is about the page or the run, not the pair, and stays the column it already is.
	for (const route of SEEDED_ROUTES) {
		if (!manifest.routes.some((r) => r.route === route)) problems.push(`seed-filters.ts lists ${route} in SEEDED_ROUTES and the route manifest has no such route — a misspelt entry would be held to nothing.`);
	}
	for (const r of records) {
		if (r.predicate === "F10" || r.verdict !== "NOT MEASURED" || !SEEDED_ROUTES.includes(r.route)) continue;
		if (pairMissing(r.evidence)) problems.push(`${r.route} ${r.predicate} is NOT MEASURED although seed-filters.ts seeds it a pair — the pair did not reach the page: ${r.reason ?? "(no reason recorded)"}`);
	}
	const withheld = report.withheld().get("F8");
	if (withheld !== undefined) problems.push(`the positive control was red, so every verdict was withheld: ${withheld}`);

	// The known PASS. The jobs page is the standard's own pilot (`lib/query/README.md`), so an F8–F10
	// that does not pass on it is first a question about THIS instrument, and is read as one.
	const known = records.filter((r) => r.route === KNOWN_PASS_ROUTE);
	for (const r of known) {
		if (r.verdict !== "PASS") problems.push(`the known-PASS surface ${KNOWN_PASS_ROUTE} reported ${r.predicate} ${r.verdict}${r.reason ? ` — ${r.reason}` : ""}: read its evidence before believing any other route's verdict.`);
	}
	console.log(lines.join("\n"));
	expect(problems.join("\n"), `this run may not be read as an F8–F10 board:\n${lines.join("\n")}`).toBe("");
});

/**
 * Whether a NOT MEASURED record's evidence shows a list that answered and still had no narrowing
 * pair: an answered count under MIN_ROWS, or the option list a facet search gave up on. Evidence of
 * any other shape — or none — is not read as a missing pair.
 */
function pairMissing(evidence: unknown): boolean {
	if (typeof evidence !== "object" || evidence === null) return false;
	if ("options" in evidence && Array.isArray(evidence.options)) return true;
	if (!("count" in evidence)) return false;
	const count = evidence.count;
	if (typeof count !== "object" || count === null || !("value" in count) || !("busy" in count)) return false;
	return count.busy === false && typeof count.value === "number" && count.value < MIN_ROWS;
}

/** The shape `report.write()` produces. Narrowed, never cast — CLAUDE.md §6. */
function isRecordFile(value: unknown): value is { records: { route: string; predicate: string; verdict: string; reason?: string; evidence?: unknown }[] } {
	return (
		typeof value === "object" &&
		value !== null &&
		"records" in value &&
		Array.isArray(value.records) &&
		value.records.every((r: unknown) => typeof r === "object" && r !== null && "predicate" in r && "verdict" in r && "route" in r)
	);
}
