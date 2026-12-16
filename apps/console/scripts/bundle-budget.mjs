#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// R10 — first-load JS per console route, gzip, against `apps/console/perf-budgets.yaml` (#9379,
// product-exercise spec §4.1 item 3, ceilings §4.7). A static check over the BUILD, not a browser:
//
//   node apps/console/scripts/bundle-budget.mjs --check      after `next build`; exit 1 on a route over
//                                                            its ceiling, or on any refusal below
//   node apps/console/scripts/bundle-budget.mjs --self-test
//
// Do NOT pipe it: a pipe reports the exit code of its last command.
//
// ── WHAT IT READS ────────────────────────────────────────────────────────────────────────────
//
// The spec named `app-build-manifest.json`. Next 16 no longer writes one. What it writes instead, on
// every Turbopack build, is `.next/diagnostics/route-bundle-stats.json` (next/dist/build/
// route-bundle-stats.js): per app route, the JS chunks its first load fetches — the union of every
// segment's `entryJSFiles` from the client-reference manifest, plus the shared `rootMainFiles`. That is
// Next's own answer to "what does this route load first", so this file sums it rather than deriving a
// second one. Next reports the sizes uncompressed; R10 is gzip, so each chunk is gzipped here (zlib,
// default level — what a gzip-serving proxy sends) and the route's number is the sum, in kB (1000 B).
//
// ── WHICH CEILING ────────────────────────────────────────────────────────────────────────────
//
// A route with a row in `route_bundle_ceilings` is held to THAT ceiling, and it is enforced (#9475):
// the route's own measured size × 1.2 at the first recording, only ever lowered after. Every route
// carries one since #9475; a route added later has none until its first CI measurement is recorded,
// and until then it falls back to its class row and is reported, not failed, like any PROPOSED row.
//
// A route's class comes from `route_classes` in the ceilings file. The `canvas` class is held to
// `bundle-first-load-canvas`; every other route, public or private, to `bundle-first-load-shell`. The
// number is the row's committed `ceiling` once it is MEASURED and its `target` before. Those two
// targets (250 kB, 500 kB) are the LONG-TERM goal, not a beta gate (maintainer ruling 2026-12-16).
//
// ── RECORDING ────────────────────────────────────────────────────────────────────────────────
//
// `--check` prints one `R10-MEASURED {"<route>": kB, …}` line. Save the JSON and run
//   node scripts/exercise/lib/perf-budgets.mjs --record-routes <file.json>
// which commits a ceiling for a route that has none and lowers (never raises) one that has.
//
// ── WHAT FAILS THE JOB ───────────────────────────────────────────────────────────────────────
//
// Ruling D4: a ceiling is ENFORCED only once its row is MEASURED. Against a PROPOSED row a route over
// the target is reported (a `::warning::` and a bold cell in the job summary) and does not fail the
// job. The first CI measurement (#9441) put every console route over the 250 kB shell target — 345 kB
// for the root layout alone, 1341 kB at the worst — so enforcing a target today would make every
// console PR red at once, and `--record` cannot help: the ratchet commits min(target, 1.2 × measured),
// which is the target itself. That is why the enforced number is the per-route ceiling above: a route
// over ITS ceiling fails the job, and a planted 1 MB import fails it (`--self-test` proves both).
// Next's framework routes (`/_not-found`, `/_global-error`) are not console pages and carry no class;
// they are held to the shell row too, because a visitor downloads them all the same.
//
// ── WHAT IT REFUSES (exit 1, never a quiet pass) ──────────────────────────────────────────────
//
//   · a build with no stats file — the bundler changed and R10 would read nothing;
//   · a stats file with no rows, or with a chunk path that does not exist;
//   · a console route (`console-routes.mjs`, both surfaces) with no class in `route_classes`, or a
//     class row naming a route that no longer exists — the classification is a ledger, and a ledger
//     nobody is forced to keep complete stops being one.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { collectConsoleRoutes } from "../../../scripts/lib/console-routes.mjs";
import { loadBudgets } from "../../../scripts/exercise/lib/perf-budgets.mjs";
import { explain } from "./bundle-explain.tmp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(CONSOLE_DIR, "..", "..");
export const STATS = ".next/diagnostics/route-bundle-stats.json";

/** The budget row a class is held to. */
export function rowFor(cls) {
	return cls === "canvas" ? "bundle-first-load-canvas" : "bundle-first-load-shell";
}

/**
 * The ceiling a row holds a measurement to: the committed `ceiling` once MEASURED, else the `target`.
 * @param {Record<string, unknown>} row
 * @returns {number}
 */
export function effectiveCeiling(row) {
	return row.status === "MEASURED" && typeof row.ceiling === "number" ? row.ceiling : Number(row.target);
}

/**
 * Score every route of a build. Pure: the caller supplies the stats rows, a chunk sizer and the
 * ceilings document, so `--self-test` drives every branch on fixtures.
 *
 * @param {object} args
 * @param {Array<{route: string, firstLoadChunkPaths: string[]}>} args.rows  route-bundle-stats.json
 * @param {(chunk: string) => number|null} args.gzipBytes  gzip size of a chunk, or null when it is missing
 * @param {Record<string, unknown>} args.budgets  the parsed ceilings file
 * @param {string[]} args.consoleRoutes  every console route, both surfaces
 * @returns {{problems: string[], results: Array<{route: string, cls: string, kB: number, ceiling: number, row: string, status: string, over: boolean, enforced: boolean}>}}
 *   `row` is the class row, or `route` when the route's own ceiling applies.
 */
export function evaluate({ rows, gzipBytes, budgets, consoleRoutes }) {
	/** @type {string[]} */
	const problems = [];
	const classes = new Map(
		(Array.isArray(budgets.route_classes) ? budgets.route_classes : []).map((c) => [String(c.route), String(c.class)]),
	);
	const known = new Set(consoleRoutes);
	for (const route of consoleRoutes) {
		if (!classes.has(route)) problems.push(`${route} has no class in perf-budgets.yaml route_classes — classify it (list, detail, canvas or shell).`);
	}
	for (const route of classes.keys()) {
		if (!known.has(route)) problems.push(`perf-budgets.yaml route_classes names ${route}, which is not a console route any more — delete the row.`);
	}
	const budgetRows = new Map(
		(Array.isArray(budgets.budgets) ? budgets.budgets : []).map((r) => [String(r.id), r]),
	);
	const routeCeilings = new Map(
		(Array.isArray(budgets.route_bundle_ceilings) ? budgets.route_bundle_ceilings : []).map((r) => [String(r.route), Number(r.ceiling)]),
	);
	for (const route of routeCeilings.keys()) {
		if (!known.has(route) && !route.startsWith("/_")) problems.push(`perf-budgets.yaml route_bundle_ceilings names ${route}, which is not a console route any more — delete the row.`);
	}
	if (rows.length === 0) problems.push(`${STATS} has no routes — a build that measured nothing is not a build within budget.`);
	/** @type {Array<{route: string, cls: string, kB: number, ceiling: number, row: string, status: string, over: boolean, enforced: boolean}>} */
	const results = [];
	for (const r of rows) {
		const framework = r.route.startsWith("/_");
		const cls = classes.get(r.route) ?? (framework ? "shell" : undefined);
		if (cls === undefined) {
			problems.push(`${STATS} lists ${r.route}, which neither the route seam nor route_classes knows — the build and the seam disagree.`);
			continue;
		}
		const id = rowFor(cls);
		const row = budgetRows.get(id);
		if (row === undefined) {
			problems.push(`perf-budgets.yaml has no ${id} row.`);
			continue;
		}
		let bytes = 0;
		for (const chunk of r.firstLoadChunkPaths ?? []) {
			if (!chunk.endsWith(".js")) continue;
			const size = gzipBytes(chunk);
			if (size === null) {
				problems.push(`${r.route}: chunk ${chunk} is listed and does not exist — the stats and the build are from different runs.`);
				continue;
			}
			bytes += size;
		}
		const kB = Math.round(bytes / 100) / 10;
		const own = routeCeilings.get(r.route);
		if (own !== undefined) {
			results.push({ route: r.route, cls, kB, ceiling: own, row: "route", status: "MEASURED", over: kB > own, enforced: true });
			continue;
		}
		const ceiling = effectiveCeiling(row);
		results.push({ route: r.route, cls, kB, ceiling, row: id, status: String(row.status), over: kB > ceiling, enforced: row.status === "MEASURED" });
	}
	results.sort((a, b) => b.kB - a.kB || a.route.localeCompare(b.route));
	return { problems, results };
}

/** The markdown table for the job summary. */
export function renderSummary(results) {
	const L = ["### R10 — first-load JS per route (gzip)", "", "| route | class | kB | ceiling | row |", "|---|---|---:|---:|---|"];
	for (const r of results) L.push(`| \`${r.route}\` | ${r.cls} | ${r.over ? `**${r.kB}**` : r.kB} | ${r.ceiling} | ${r.row} (${r.status}) |`);
	L.push("");
	L.push("A `route` row is the route's own ceiling (`route_bundle_ceilings`), enforced. Every route's size, for `node scripts/exercise/lib/perf-budgets.mjs --record-routes <file.json>`, is the `R10-MEASURED` line in the job log.");
	return `${L.join("\n")}\n`;
}

/** The measurements as one JSON object of route → kB, the input of `perf-budgets.mjs --record-routes`. */
export function measuredLine(results) {
	return `R10-MEASURED ${JSON.stringify(Object.fromEntries(results.map((r) => [r.route, r.kB])))}`;
}

/** A chunk sizer over a real build directory, cached. */
function sizerFor(consoleDir) {
	/** @type {Map<string, number|null>} */
	const cache = new Map();
	return (chunk) => {
		if (cache.has(chunk)) return cache.get(chunk) ?? null;
		const file = path.join(consoleDir, chunk);
		const size = existsSync(file) ? gzipSync(readFileSync(file)).length : null;
		cache.set(chunk, size);
		return size;
	};
}

/** `--check` over the real build. Returns the exit code. */
function check() {
	const statsFile = path.join(CONSOLE_DIR, STATS);
	if (!existsSync(statsFile)) {
		const built = existsSync(path.join(CONSOLE_DIR, ".next", "BUILD_ID"));
		console.error(
			built
				? `bundle-budget: the console is built and ${STATS} is missing — Next stopped writing it (a bundler change?). R10 cannot measure; refusing rather than passing.`
				: "bundle-budget: no console build here (apps/console/.next/BUILD_ID is missing). Run `next build` first.",
		);
		return 1;
	}
	/** @type {unknown} */
	const parsed = JSON.parse(readFileSync(statsFile, "utf8"));
	if (!Array.isArray(parsed)) {
		console.error(`bundle-budget: ${STATS} is not an array of routes.`);
		return 1;
	}
	const consoleRoutes = [
		...collectConsoleRoutes({ repoRoot: REPO_ROOT }).routes,
		...collectConsoleRoutes({ repoRoot: REPO_ROOT, surface: "public" }).routes,
	].map((r) => r.route);
	const { problems, results } = evaluate({ rows: parsed, gzipBytes: sizerFor(CONSOLE_DIR), budgets: loadBudgets(REPO_ROOT), consoleRoutes });
	const summary = renderSummary(results);
	console.log(summary);
	console.log(measuredLine(results));
	explain(parsed, CONSOLE_DIR);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
	const over = results.filter((r) => r.over && r.enforced);
	const overTarget = results.filter((r) => r.over && !r.enforced);
	for (const r of over) console.error(`::error::R10 ${r.route}: ${r.kB} kB of first-load JS (gzip), over ${r.row === "route" ? "its own" : `the ${r.row}`} ceiling of ${r.ceiling} kB`);
	if (overTarget.length > 0) {
		// One annotation, not one per route: the list is in the job summary.
		console.log(
			`::warning::R10: ${overTarget.length} of ${results.length} routes are over a PROPOSED first-load JS target (largest ${overTarget[0].kB} kB, ${overTarget[0].route}). Not enforced until the row is MEASURED (ruling D4).`,
		);
	}
	for (const p of problems) console.error(`::error::bundle-budget: ${p}`);
	if (problems.length > 0 || over.length > 0) {
		console.error(`\nbundle-budget: ${over.length} route(s) over an enforced ceiling, ${problems.length} refusal(s).`);
		return 1;
	}
	console.log(`bundle-budget: ${results.length} routes measured; none over an enforced ceiling (${overTarget.length} over a PROPOSED target).`);
	return 0;
}

// ── self-test ─────────────────────────────────────────────────────────────────────────────────

/** @returns {number} 0 when every assertion held */
function selfTest() {
	let failures = 0;
	const ok = (label, cond) => {
		console.log(`${cond ? "ok  " : "FAIL"} - ${label}`);
		if (!cond) failures++;
	};
	const dir = mkdtempSync(path.join(tmpdir(), "bundle-budget-"));
	try {
		mkdirSync(path.join(dir, ".next", "static", "chunks"), { recursive: true });
		const put = (name, bytes) => writeFileSync(path.join(dir, ".next", "static", "chunks", name), bytes);
		// Compressible framework code: a 300 kB file of repeated source gzips to almost nothing.
		put("framework.js", Buffer.from("export const a = 1;\n".repeat(15_000)));
		put("page.js", Buffer.from("function f() { return 42; }\n".repeat(2_000)));
		// THE PLANTED IMPORT: 1 MB of random bytes, which gzip cannot shrink.
		put("planted.js", randomBytes(1_000_000));
		const budgets = {
			route_classes: [
				{ route: "/a", class: "list" },
				{ route: "/b", class: "detail" },
				{ route: "/c", class: "canvas" },
			],
			budgets: [
				{ id: "bundle-first-load-shell", status: "PROPOSED", target: 250, ceiling: null },
				{ id: "bundle-first-load-canvas", status: "PROPOSED", target: 500, ceiling: null },
			],
		};
		const chunks = (...names) => names.map((n) => `.next/static/chunks/${n}`);
		const sizer = sizerFor(dir);
		const base = evaluate({
			rows: [
				{ route: "/a", firstLoadChunkPaths: chunks("framework.js", "page.js") },
				{ route: "/b", firstLoadChunkPaths: chunks("framework.js") },
				{ route: "/c", firstLoadChunkPaths: chunks("framework.js", "page.js") },
			],
			gzipBytes: sizer,
			budgets,
			consoleRoutes: ["/a", "/b", "/c"],
		});
		ok("a build within budget has no problems and no route over", base.problems.length === 0 && base.results.every((r) => !r.over));
		ok("sizes are gzip, not raw — 300 kB of repeated source is a few kB", (base.results.find((r) => r.route === "/b")?.kB ?? 999) < 10);
		const planted = evaluate({
			rows: [{ route: "/a", firstLoadChunkPaths: chunks("framework.js", "page.js", "planted.js") }, { route: "/c", firstLoadChunkPaths: chunks("framework.js", "planted.js") }],
			gzipBytes: sizer,
			budgets,
			consoleRoutes: ["/a", "/b", "/c"],
		});
		ok("a planted 1 MB import puts a shell route over its target", planted.results.find((r) => r.route === "/a")?.over === true);
		ok("...which is reported, not enforced, while the row is PROPOSED (ruling D4)", planted.results.find((r) => r.route === "/a")?.enforced === false);
		const plantedMeasured = evaluate({
			rows: [{ route: "/a", firstLoadChunkPaths: chunks("framework.js", "page.js", "planted.js") }, { route: "/b", firstLoadChunkPaths: chunks("framework.js") }],
			gzipBytes: sizer,
			budgets: { ...budgets, budgets: [{ id: "bundle-first-load-shell", status: "MEASURED", target: 250, ceiling: 250 }, budgets.budgets[1]] },
			consoleRoutes: ["/a", "/b", "/c"],
		});
		ok(
			"R10 FAILS the route carrying a planted 1 MB import once the row is MEASURED, and only that route",
			plantedMeasured.results.filter((r) => r.over && r.enforced).map((r) => r.route).join(",") === "/a",
		);
		ok("...and a canvas route too, against the canvas row", planted.results.find((r) => r.route === "/c")?.over === true && planted.results.find((r) => r.route === "/c")?.row === "bundle-first-load-canvas");
		const measured = {
			...budgets,
			budgets: [{ id: "bundle-first-load-shell", status: "MEASURED", target: 250, ceiling: 1 }, budgets.budgets[1]],
		};
		ok(
			"a MEASURED row holds the route to its committed ceiling, not the target",
			evaluate({ rows: [{ route: "/b", firstLoadChunkPaths: chunks("page.js") }], gzipBytes: sizer, budgets: measured, consoleRoutes: ["/a", "/b", "/c"] }).results[0].ceiling === 1,
		);
		ok("an empty stats file is a refusal, not a clean build", evaluate({ rows: [], gzipBytes: sizer, budgets, consoleRoutes: ["/a", "/b", "/c"] }).problems.some((p) => p.includes("has no routes")));
		ok(
			"a console route with no class is a refusal",
			evaluate({ rows: [{ route: "/a", firstLoadChunkPaths: [] }], gzipBytes: sizer, budgets, consoleRoutes: ["/a", "/b", "/c", "/d"] }).problems.some((p) => p.includes("/d has no class")),
		);
		ok(
			"a class row for a route that is gone is a refusal",
			evaluate({ rows: [{ route: "/a", firstLoadChunkPaths: [] }], gzipBytes: sizer, budgets, consoleRoutes: ["/a", "/b"] }).problems.some((p) => p.includes("names /c")),
		);
		ok(
			"a listed chunk that does not exist is a refusal",
			evaluate({ rows: [{ route: "/a", firstLoadChunkPaths: chunks("gone.js") }], gzipBytes: sizer, budgets, consoleRoutes: ["/a", "/b", "/c"] }).problems.some((p) => p.includes("gone.js")),
		);
		ok(
			"a framework route needs no class and is held to the shell row",
			evaluate({ rows: [{ route: "/_not-found", firstLoadChunkPaths: chunks("framework.js") }], gzipBytes: sizer, budgets, consoleRoutes: ["/a", "/b", "/c"] }).results[0]?.row === "bundle-first-load-shell",
		);
		ok(
			"a built route the seam does not know is a refusal",
			evaluate({ rows: [{ route: "/ghost", firstLoadChunkPaths: [] }], gzipBytes: sizer, budgets, consoleRoutes: ["/a", "/b", "/c"] }).problems.some((p) => p.includes("/ghost")),
		);
		ok("the summary names the planted route's size in bold", renderSummary(planted.results).includes("**"));
		// #9475: a route's own MEASURED ceiling — enforced, and above the class target.
		const perRoute = { ...budgets, route_bundle_ceilings: [{ route: "/a", first_measurement: 400, ceiling: 480 }] };
		const withinOwn = evaluate({ rows: [{ route: "/a", firstLoadChunkPaths: chunks("framework.js", "page.js") }], gzipBytes: () => 200_000, budgets: perRoute, consoleRoutes: ["/a", "/b", "/c"] });
		ok("a route within its own ceiling passes though it is over the class target", withinOwn.results[0].ceiling === 480 && withinOwn.results[0].over === false && withinOwn.results[0].enforced === true);
		const plantedOwn = evaluate({ rows: [{ route: "/a", firstLoadChunkPaths: chunks("framework.js", "page.js", "planted.js") }, { route: "/b", firstLoadChunkPaths: chunks("framework.js") }], gzipBytes: sizer, budgets: { ...perRoute, route_bundle_ceilings: [{ route: "/a", first_measurement: 10, ceiling: 12 }] }, consoleRoutes: ["/a", "/b", "/c"] });
		ok(
			"R10 FAILS a route whose planted 1 MB import crosses its OWN ceiling, while the class row is still PROPOSED",
			plantedOwn.results.filter((r) => r.over && r.enforced).map((r) => r.route).join(",") === "/a",
		);
		ok(
			"a route ceiling for a route that is gone is a refusal",
			evaluate({ rows: [{ route: "/a", firstLoadChunkPaths: [] }], gzipBytes: sizer, budgets: { ...budgets, route_bundle_ceilings: [{ route: "/gone", first_measurement: 1, ceiling: 1 }] }, consoleRoutes: ["/a", "/b", "/c"] }).problems.some((p) => p.includes("/gone")),
		);
		ok("the measured line is the JSON --record-routes reads", JSON.parse(measuredLine(base.results).replace(/^R10-MEASURED /, ""))["/b"] === base.results.find((r) => r.route === "/b")?.kB);
		// The real ceilings file must classify every route the seam knows, today.
		const real = loadBudgets(REPO_ROOT);
		const realRoutes = [
			...collectConsoleRoutes({ repoRoot: REPO_ROOT }).routes,
			...collectConsoleRoutes({ repoRoot: REPO_ROOT, surface: "public" }).routes,
		].map((r) => r.route);
		const realProblems = evaluate({ rows: [{ route: realRoutes[0], firstLoadChunkPaths: [] }], gzipBytes: () => 0, budgets: real, consoleRoutes: realRoutes }).problems;
		ok(`the committed route_classes cover all ${realRoutes.length} console routes and name no stale one`, realProblems.length === 0);
		for (const p of realProblems) console.log(`       ${p}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log(failures === 0 ? "\nself-test: all passed" : `\nself-test: ${failures} FAILED`);
	return failures === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	const mode = process.argv[2];
	if (process.argv.length !== 3 || (mode !== "--check" && mode !== "--self-test")) {
		console.error("Usage: node apps/console/scripts/bundle-budget.mjs --check | --self-test");
		process.exit(2);
	}
	try {
		process.exit(mode === "--self-test" ? selfTest() : check());
	} catch (err) {
		console.error(`bundle-budget: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
