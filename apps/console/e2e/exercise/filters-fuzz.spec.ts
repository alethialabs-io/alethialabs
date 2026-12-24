// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// FILTER FUZZ OVER EVERY FILTER-STANDARD LIST ROUTE (spec §4.1, PX-L2 #9380). One test per route.
//
// `filters-fuzz.ts` holds the measurement and states every check; this file owns the subject set,
// the seeding, the route loop, the recording and the findings.
//
// ── THE SUBJECT SET IS DERIVED ───────────────────────────────────────────────────────────────────
//
// The routes are every route `apps/console/scripts/audit-report.mjs --filter-surfaces` says owns a
// filter surface — the same seam F1–F10 read (`subjectSet()` in `e2e/audit/filters.ts`), which joins
// the route manifest (`scripts/lib/console-routes.mjs`) with each surface's `useFilterUrlSync` call.
// Nothing here names a route: a list page added to the console is fuzzed on the next run, and a
// route the two seams disagree about raises instead of being skipped.
//
// ── IT RUNS IN `audit-interaction`, AFTER R8 ─────────────────────────────────────────────────────
//
// The project is serial with one worker and no retries, and Playwright runs its files in path order,
// so this file runs after `audit/inert.spec.ts` has counted its controls: the rows it seeds through
// `seedFilterFixtures()` (the F8–F10 pairs, so a facet has something to narrow) cannot move R8's
// count, and `afterAll` removes them again — all but the two append-only activity rows that file
// already explains. In the release gate this file runs in a slot without `inert.spec.ts` (each slot
// is a separate job with its own database), after `filters.spec.ts`, so there R8 never sees its rows.
//
// ── WHAT FAILS THE RUN, AND WHAT IS A FINDING ────────────────────────────────────────────────────
//
// A failed CHECK is a finding, written to `test-results/exercise-findings/filters-fuzz.jsonl` in the
// ledger schema, one per check naming every route that showed it — the same posture as F8–F10, which
// record verdicts rather than red tests. What fails the run is an instrument that could not measure:
// the positive control red, a subject route with no record, fewer measured routes than the floor, or
// a ledger the filer refuses.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

import { materialize, resolveOrgSlug, resolveOwner, type AuditContext } from "../audit/context";
import { subjectSet } from "../audit/filters";
import { consoleRoutes } from "../audit/manifest";
import { closeDb } from "../helpers/db";
import { cleanFilterFixtures, seedFilterFixtures, type FilterFixtures } from "../helpers/seed-filters";
import { toLedgerLines, writeLedger, type FindingDraft, type Severity } from "./findings";
import { CHECKS, filtersFuzzControl, fuzzRoute, type CheckId, type FuzzOutcome } from "./filters-fuzz";
import { createRng, SEED_ENV, seedFor } from "./rng";

/** Where each route's outcome is written as it is measured — one file per route survives a worker restart. */
const OUT_DIR = path.join(process.cwd(), "test-results", "exercise-filters-fuzz");

/** Raise from the first real run; a fall is a finding about this instrument. */
const MIN_MEASURED = 1;

/** How bad each failed check is (findings.schema.json): a wrong list is sev:2, a degraded one sev:3. */
const SEVERITY: Readonly<Record<CheckId, Severity>> = {
	url: "sev:3",
	fresh: "sev:2",
	back: "sev:2",
	count: "sev:2",
	visible: "sev:3",
	unselect: "sev:2",
	empty: "sev:3",
	reset: "sev:2",
	paging: "sev:2",
};

/** Every check, in the order findings are written. */
const CHECK_IDS: readonly CheckId[] = ["url", "fresh", "back", "count", "visible", "unselect", "empty", "reset", "paging"];

const manifest = consoleRoutes();
const subject = subjectSet().routes.filter((r) => r.surfaces.length > 0);
const ctx: AuditContext = { orgSlug: "", owner: { userId: "", orgId: "" } };
let fixtures: FilterFixtures | null = null;
let controlProblems: string[] | null = null;

/** One route's recorded outcome, as written to disk. */
interface RouteRecordFile extends FuzzOutcome {
	runKey: string;
	route: string;
	url: string;
	seed: number;
}

/** The file a route's outcome lives in. */
function fileFor(route: string): string {
	return path.join(OUT_DIR, `${route.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "root"}.json`);
}

/** The command that replays one route's fuzz with one seed. */
function replay(route: string, seed: number): string {
	return `${SEED_ENV}=${seed} pnpm --filter console exec playwright test --project=audit-interaction e2e/exercise/filters-fuzz.spec.ts -g "${route}"`;
}

/** Narrowed, never cast: a record file this spec wrote. */
function isRecordFile(v: unknown): v is RouteRecordFile {
	return (
		typeof v === "object" &&
		v !== null &&
		"runKey" in v &&
		typeof v.runKey === "string" &&
		"route" in v &&
		typeof v.route === "string" &&
		"status" in v &&
		(v.status === "measured" || v.status === "not-measured") &&
		"checks" in v &&
		Array.isArray(v.checks) &&
		"seed" in v &&
		typeof v.seed === "number"
	);
}

test.beforeAll(async ({ browser }, testInfo) => {
	testInfo.setTimeout(300_000);
	const context = await browser.newContext();
	const page = await context.newPage();
	ctx.orgSlug = await resolveOrgSlug(page);
	ctx.owner = await resolveOwner(ctx.orgSlug);
	// THE POSITIVE CONTROL, before any route is fuzzed: a fuzz shown not to work reports nothing.
	controlProblems = await filtersFuzzControl(page);
	await context.close();
	fixtures = await seedFilterFixtures(ctx.owner);
	mkdirSync(OUT_DIR, { recursive: true });
});

test.afterAll(async () => {
	if (fixtures !== null) await cleanFilterFixtures(fixtures);
	fixtures = null;
	await closeDb();
});

for (const route of subject) {
	test(`filter fuzz ${route.route}`, async ({ page }, testInfo) => {
		test.setTimeout(300_000);
		const seed = seedFor(`filters-fuzz:${route.route}`);
		testInfo.annotations.push({ type: "seed", description: `${seed} — ${replay(route.route, seed)}` });
		console.log(`PX-L2 filter fuzz ${route.route}: seed ${seed}`);
		const record = manifest.routes.find((r) => r.route === route.route);
		let url = route.route;
		let outcome: FuzzOutcome;
		try {
			if (record === undefined) throw new Error("the route is in the filter-surface subject set and not in the route manifest — the two seams have drifted apart");
			url = materialize(record, { ...ctx, projectSlug: fixtures?.project.slug });
			outcome = await fuzzRoute(
				page,
				{ url, surfaces: route.surfaces, elsewhere: `/${ctx.orgSlug}`, openPage: () => page.context().newPage() },
				createRng(seed),
			);
		} catch (err) {
			outcome = { status: "not-measured", reason: `the fuzz raised: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`, facets: 0, checks: [], steps: [] };
		}
		const out: RouteRecordFile = { runKey: ctx.orgSlug, route: route.route, url, seed, ...outcome };
		writeFileSync(fileFor(route.route), `${JSON.stringify(out, null, 2)}\n`);
		await testInfo.attach("filter-fuzz.json", { body: JSON.stringify(out, null, 2), contentType: "application/json" });
	});
}

test("filter fuzz measured every list route — a column of NOT MEASURED is not a pass", () => {
	const problems: string[] = [];
	if (controlProblems === null) problems.push("the positive control never ran (beforeAll did not finish)");
	else for (const p of controlProblems) problems.push(`positive control: ${p}`);
	if (subject.length === 0) problems.push("the filter-surface subject set has no list route — the derivation is broken, not the console clean");

	const records: RouteRecordFile[] = [];
	if (existsSync(OUT_DIR)) {
		for (const name of readdirSync(OUT_DIR)) {
			if (!name.endsWith(".json")) continue;
			const parsed: unknown = JSON.parse(readFileSync(path.join(OUT_DIR, name), "utf8"));
			if (isRecordFile(parsed) && parsed.runKey === ctx.orgSlug) records.push(parsed);
		}
	}
	const lines: string[] = [];
	for (const route of subject) {
		const r = records.find((x) => x.route === route.route);
		if (r === undefined) {
			problems.push(`${route.route} has no record — a route fuzzed nowhere shrinks the denominator to fit the answer`);
			continue;
		}
		const failed = r.checks.filter((c) => !c.ok);
		lines.push(
			r.status === "measured"
				? `${r.route}: ${r.checks.length} check(s), ${failed.length} failed${failed.length ? ` (${failed.map((c) => c.check).join(", ")})` : ""} · seed ${r.seed}`
				: `${r.route}: NOT MEASURED — ${r.reason}`,
		);
	}
	const measured = records.filter((r) => r.status === "measured" && subject.some((s) => s.route === r.route));
	if (measured.length < MIN_MEASURED) problems.push(`${measured.length} route(s) measured, under the floor of ${MIN_MEASURED}`);

	// One finding per failed check, naming every route that showed it.
	const drafts: FindingDraft[] = [];
	for (const check of CHECK_IDS) {
		const failing = measured.filter((r) => r.checks.some((c) => c.check === check && !c.ok));
		if (failing.length === 0) continue;
		drafts.push({
			title: `Filter fuzz: ${CHECKS[check]}`,
			ref: failing[0].route,
			alsoRefs: failing.slice(1).map((r) => r.route),
			severity: SEVERITY[check],
			repro: failing.slice(0, 4).map((r) => `${r.route} — seed ${r.seed}: ${replay(r.route, r.seed)}; steps: ${r.steps.join(" → ")}`),
			evidence: failing.flatMap((r) => r.checks.filter((c) => c.check === check && !c.ok).map((c) => `${r.route}: ${c.detail}`)).slice(0, 8),
		});
	}
	const ledger = writeLedger("filters-fuzz", toLedgerLines("filters", drafts));
	console.log(`PX-L2 filter fuzz: ${measured.length}/${subject.length} route(s) measured, ${drafts.length} finding(s) → ${ledger}\n  ${lines.join("\n  ")}`);
	expect(problems.join("\n"), `this run may not be read as a filter-fuzz board:\n  ${lines.join("\n  ")}`).toBe("");
});
