#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// apps/console/perf-budgets.yaml — the product exercise's ONE ceilings file (spec §4.7, ruling D4).
//
//   node scripts/exercise/lib/perf-budgets.mjs --check [--base <file>|--base-ref <git ref>]
//   node scripts/exercise/lib/perf-budgets.mjs --record <id> <measured p-value>
//   node scripts/exercise/lib/perf-budgets.mjs --record-routes <file.json>   (R10, per route)
//   node scripts/exercise/lib/perf-budgets.mjs --self-test
//
// THE RULE (D4). Every row starts PROPOSED: a target and nothing measured, and the target is what a
// consumer holds a number against. The first measurement commits the ceiling
// `min(target, 1.2 × first_measurement)` and the row becomes MEASURED. After that the ceiling may
// only FALL: a later measurement lowers it to `min(ceiling, 1.2 × measurement)` and never raises it.
// A row a person decides not to meet becomes WAIVED with `waived_by` naming them (X3: "met, or
// waived by the founder by name"). `--check --base…` holds the tighten-only half against the copy
// this tree goes into: a ceiling or a target that rose, a measured row that went back to PROPOSED,
// or a row that disappeared, is refused.
//
// PER-ROUTE R10 CEILINGS (#9475). The two bundle rows hold every route to a long-term TARGET (250 kB
// shell, 500 kB canvas) that no console route met at the first measurement, and D4's ratchet commits
// min(target, 1.2 × measured) — the target itself — so recording a row would have made every console
// PR red at once. The maintainer ruled (2026-12-16) that the target stays the long-term goal and is
// not a beta gate, and that each route gets a MEASURED ceiling so its size can only shrink. Those live
// in `route_bundle_ceilings`, one row per route: the first measurement commits 1.2 × it, a later one
// may only lower it (min(ceiling, 1.2 × measured)) — D4's rule without the target cap, the target
// staying on its row. `--record-routes` writes them from the `R10-MEASURED` line that
// apps/console/scripts/bundle-budget.mjs prints in CI. `--check --base…` refuses a route ceiling that
// rose, a changed first measurement, and a row dropped while its route is still classified.
//
// THE FORMAT is a strict subset of YAML, parsed here without a dependency: top-level `key: scalar`
// lines, and top-level lists of flat mappings (`  - k: v` / `    k: v`). Comments are whole lines.
// Anything else is refused with its line number rather than half-read: a budget row read short is
// a ceiling nobody enforces. `--record` rewrites the file in the same subset, keeping the leading
// comment block, so a row carries its remarks in `note:`, not in a comment.
//
// Do NOT pipe it: a pipe reports the exit code of its last command.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const BUDGETS_PATH = "apps/console/perf-budgets.yaml";

/** Every row §4.7 names, by id. A file missing one of them is refused (PX-S1 acceptance). */
export const SPEC_ROWS = [
	"field-lcp",
	"field-inp",
	"field-cls",
	"field-ttfb",
	"lab-lcp-list",
	"lab-lcp-detail",
	"lab-lcp-canvas",
	"lab-interactive",
	"bundle-first-load-shell",
	"bundle-first-load-canvas",
	"canvas-drag-frame",
	"canvas-connect-to-render",
	"canvas-undo",
	"realtime-visible-elsewhere",
	"api-cli-read",
	"api-cli-write",
	"api-mcp-tools-list",
	"api-mcp-read-tool",
	"cli-help-cold-start",
	"cli-read-wall",
	"queue-claim-warm",
	"queue-claim-cold",
	"job-plan",
	"job-deploy-hetzner",
	"job-deploy-aws",
	"job-deploy-gcp",
	"job-deploy-azure",
	"job-deploy-alibaba",
	"job-destroy-hetzner",
	"job-destroy-aws",
	"job-destroy-gcp",
	"job-destroy-azure",
	"job-destroy-alibaba",
	"recovery-stuck-job",
];

const STATUSES = ["PROPOSED", "MEASURED", "WAIVED"];
const UNITS = ["ms", "s", "kB", "score"];
const ROW_FIELDS = [
	"id",
	"layer",
	"what",
	"metric",
	"stat",
	"unit",
	"scope",
	"target",
	"measured_where",
	"consumer",
	"status",
	"first_measurement",
	"ceiling",
	"waived_by",
	"note",
];
const REQUIRED_ROW_FIELDS = ["id", "layer", "what", "metric", "stat", "unit", "scope", "target", "measured_where", "consumer", "status"];
const ROUTE_CLASSES = ["list", "detail", "canvas", "shell"];

// ── the YAML subset ────────────────────────────────────────────────────────────────────────

/**
 * One scalar of the subset.
 * @param {string} raw
 * @param {number} line
 * @returns {string|number|boolean|null}
 */
function scalar(raw, line) {
	const t = raw.trim();
	if (t === "null" || t === "~") return null;
	if (t === "true") return true;
	if (t === "false") return false;
	if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
	if (t.startsWith('"')) {
		try {
			return JSON.parse(t);
		} catch {
			throw new Error(`line ${line}: unreadable double-quoted string`);
		}
	}
	if (t === "" || /^[[{'&*!|>%@`]/.test(t) || / #/.test(t)) {
		throw new Error(`line ${line}: "${t}" is outside the YAML subset this file uses (quote it with "…")`);
	}
	return t;
}

/**
 * Parse the subset. Returns the top-level mapping; lists hold flat objects.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
export function parseSubset(text) {
	/** @type {Record<string, unknown>} */
	const doc = {};
	/** @type {Array<Record<string, unknown>>|null} */
	let list = null;
	/** @type {Record<string, unknown>|null} */
	let item = null;
	const lines = text.split("\n");
	lines.forEach((rawLine, i) => {
		const n = i + 1;
		const line = rawLine.replace(/\s+$/, "");
		if (line.trim() === "" || /^\s*#/.test(line)) return;
		let m = /^([a-z_]+):(?:\s+(.*))?$/.exec(line);
		if (m) {
			if (m[1] in doc) throw new Error(`line ${n}: duplicate key ${m[1]}`);
			item = null;
			if (m[2] === undefined) {
				list = [];
				doc[m[1]] = list;
			} else if (m[2].trim() === "[]") {
				list = null;
				doc[m[1]] = [];
			} else {
				list = null;
				doc[m[1]] = scalar(m[2], n);
			}
			return;
		}
		m = /^ {2}- ([a-z_]+):(?:\s+(.*))?$/.exec(line);
		if (m && list !== null) {
			item = {};
			list.push(item);
			item[m[1]] = scalar(m[2] ?? "", n);
			return;
		}
		m = /^ {4}([a-z_]+):(?:\s+(.*))?$/.exec(line);
		if (m && item !== null) {
			if (m[1] in item) throw new Error(`line ${n}: duplicate field ${m[1]}`);
			item[m[1]] = scalar(m[2] ?? "", n);
			return;
		}
		throw new Error(`line ${n}: not in the YAML subset this file uses: ${line.trim().slice(0, 80)}`);
	});
	return doc;
}

/**
 * One scalar written back in the subset.
 * @param {unknown} v
 * @returns {string}
 */
function writeScalar(v) {
	if (v === null || v === undefined) return "null";
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	const s = String(v);
	const plain = /^[A-Za-z0-9/(][^#"]*$/.test(s) && !/ #|: /.test(s) && !/^(?:null|true|false|~|-?\d+(?:\.\d+)?)$/.test(s);
	return plain ? s : JSON.stringify(s);
}

/**
 * Write `doc` back in the subset, after `comment` (the file's leading comment block).
 * @param {Record<string, unknown>} doc
 * @param {string} comment
 * @returns {string}
 */
export function writeSubset(doc, comment) {
	const out = [comment.replace(/\n*$/, ""), ""];
	for (const [k, v] of Object.entries(doc)) {
		if (Array.isArray(v)) {
			if (v.length === 0) {
				out.push(`${k}: []`);
				continue;
			}
			out.push(`${k}:`);
			for (const row of v) {
				Object.entries(row).forEach(([f, x], j) => out.push(`${j === 0 ? "  - " : "    "}${f}: ${writeScalar(x)}`));
			}
		} else {
			out.push(`${k}: ${writeScalar(v)}`);
		}
	}
	return `${out.join("\n")}\n`;
}

/**
 * The leading comment block of a file (every line up to the first non-comment line).
 * @param {string} text
 * @returns {string}
 */
export function leadingComment(text) {
	const lines = text.split("\n");
	const end = lines.findIndex((l) => l.trim() !== "" && !l.startsWith("#"));
	return lines.slice(0, end === -1 ? lines.length : end).join("\n");
}

// ── the rule ───────────────────────────────────────────────────────────────────────────────

/**
 * Round to three significant decimals, so 1.2 × 0.08 is 0.096 and not 0.09599999999999999.
 * @param {number} n
 * @returns {number}
 */
function round(n) {
	return Math.round(n * 1000) / 1000;
}

/**
 * The committed ceiling after a measurement: the first commits min(target, 1.2 × first), every
 * later one may only lower it. Returns a new row; never raises a ceiling.
 * @param {Record<string, unknown>} row
 * @param {number} measured
 * @returns {Record<string, unknown>}
 */
export function ratchet(row, measured) {
	if (typeof measured !== "number" || !Number.isFinite(measured) || measured < 0) {
		throw new Error(`${row.id}: a measurement must be a non-negative number, got ${measured}`);
	}
	if (row.status === "WAIVED") return { ...row };
	const target = /** @type {number} */ (row.target);
	if (row.first_measurement === null || row.first_measurement === undefined) {
		return { ...row, status: "MEASURED", first_measurement: measured, ceiling: round(Math.min(target, 1.2 * measured)) };
	}
	const ceiling = /** @type {number} */ (row.ceiling);
	return { ...row, ceiling: round(Math.min(ceiling, 1.2 * measured)) };
}

/**
 * One route's R10 ceiling after a measurement (#9475): the first commits 1.2 × it, a later one may
 * only lower it. D4's ratchet without the target cap — the class row keeps the long-term target.
 * @param {Record<string, unknown>|undefined} row  the route's current row, if it has one
 * @param {string} route
 * @param {number} measured  kB, gzip
 * @returns {Record<string, unknown>}
 */
export function routeRatchet(row, route, measured) {
	if (typeof measured !== "number" || !Number.isFinite(measured) || measured <= 0) {
		throw new Error(`${route}: a bundle measurement must be a positive number, got ${measured}`);
	}
	if (row === undefined) return { route, first_measurement: measured, ceiling: round(1.2 * measured) };
	return { ...row, ceiling: round(Math.min(/** @type {number} */ (row.ceiling), 1.2 * measured)) };
}

/**
 * Every rule a budgets document must satisfy on its own.
 * @param {Record<string, unknown>} doc
 * @returns {string[]} errors; empty when valid
 */
export function validate(doc) {
	const errors = [];
	if (doc.schema !== "perf-budgets/v1") errors.push(`schema must be perf-budgets/v1, got ${doc.schema}`);
	for (const k of ["spec", "ratchet", "lab_rule", "field_rule"]) if (typeof doc[k] !== "string") errors.push(`top-level ${k} is missing`);
	const rows = doc.budgets;
	if (!Array.isArray(rows) || rows.length === 0) {
		errors.push("budgets: no rows (an empty ceilings file holds nothing to anything)");
		return errors;
	}
	const ids = new Set();
	for (const r of rows) {
		const id = String(r.id);
		if (ids.has(id)) errors.push(`${id}: duplicate id`);
		ids.add(id);
		for (const f of REQUIRED_ROW_FIELDS) if (r[f] === undefined || r[f] === null || r[f] === "") errors.push(`${id}: ${f} is missing`);
		for (const f of Object.keys(r)) if (!ROW_FIELDS.includes(f)) errors.push(`${id}: unknown field ${f}`);
		if (!UNITS.includes(String(r.unit))) errors.push(`${id}: unit ${r.unit} is not one of ${UNITS.join(", ")}`);
		if (typeof r.target !== "number" || r.target <= 0) errors.push(`${id}: target must be a positive number`);
		if (!STATUSES.includes(String(r.status))) errors.push(`${id}: status ${r.status} is not one of ${STATUSES.join(", ")}`);
		if (r.status === "PROPOSED" && (r.first_measurement ?? null) !== null) errors.push(`${id}: PROPOSED carries a first_measurement`);
		if (r.status === "PROPOSED" && (r.ceiling ?? null) !== null) errors.push(`${id}: PROPOSED carries a ceiling (the target applies until a first measurement)`);
		if (r.status === "MEASURED") {
			if (typeof r.first_measurement !== "number") errors.push(`${id}: MEASURED without a first_measurement`);
			else if (typeof r.ceiling !== "number") errors.push(`${id}: MEASURED without a ceiling`);
			else if (r.ceiling > round(Math.min(/** @type {number} */ (r.target), 1.2 * r.first_measurement))) {
				errors.push(`${id}: ceiling ${r.ceiling} is above min(target, 1.2 × first_measurement) = ${round(Math.min(/** @type {number} */ (r.target), 1.2 * r.first_measurement))}`);
			}
		}
		if (r.status === "WAIVED" && (typeof r.waived_by !== "string" || r.waived_by.trim() === "")) errors.push(`${id}: WAIVED must name who waived it (waived_by)`);
	}
	for (const id of SPEC_ROWS) if (!ids.has(id)) errors.push(`${id}: a §4.7 row is missing`);
	const classes = doc.route_classes;
	if (!Array.isArray(classes)) errors.push("route_classes: missing (write `route_classes: []` while nothing is classified)");
	else {
		const seen = new Set();
		for (const c of classes) {
			if (typeof c.route !== "string" || !c.route.startsWith("/")) errors.push(`route_classes: bad route ${c.route}`);
			if (!ROUTE_CLASSES.includes(String(c.class))) errors.push(`route_classes ${c.route}: class ${c.class} is not one of ${ROUTE_CLASSES.join(", ")}`);
			if (seen.has(c.route)) errors.push(`route_classes: ${c.route} twice`);
			seen.add(c.route);
		}
	}
	const ceilings = doc.route_bundle_ceilings;
	if (ceilings !== undefined && !Array.isArray(ceilings)) errors.push("route_bundle_ceilings: must be a list");
	else if (Array.isArray(ceilings)) {
		const classified = new Set(Array.isArray(classes) ? classes.map((c) => c.route) : []);
		const seen = new Set();
		for (const c of ceilings) {
			const where = `route_bundle_ceilings ${c.route}`;
			if (typeof c.route !== "string" || !c.route.startsWith("/")) errors.push(`route_bundle_ceilings: bad route ${c.route}`);
			if (seen.has(c.route)) errors.push(`${where}: twice`);
			seen.add(c.route);
			if (!classified.has(c.route) && !String(c.route).startsWith("/_")) errors.push(`${where}: not in route_classes`);
			for (const f of Object.keys(c)) if (!["route", "first_measurement", "ceiling"].includes(f)) errors.push(`${where}: unknown field ${f}`);
			if (typeof c.first_measurement !== "number" || c.first_measurement <= 0) errors.push(`${where}: first_measurement must be a positive number`);
			else if (typeof c.ceiling !== "number") errors.push(`${where}: ceiling must be a number`);
			else if (c.ceiling > round(1.2 * c.first_measurement)) errors.push(`${where}: ceiling ${c.ceiling} is above 1.2 × first_measurement = ${round(1.2 * c.first_measurement)}`);
		}
	}
	return errors;
}

/**
 * The tighten-only half: what `head` may not do to `base`.
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown>} head
 * @returns {string[]}
 */
export function tightenOnly(base, head) {
	const errors = [];
	const headRows = new Map((/** @type {Array<Record<string, unknown>>} */ (head.budgets ?? [])).map((r) => [r.id, r]));
	for (const b of /** @type {Array<Record<string, unknown>>} */ (base.budgets ?? [])) {
		const h = headRows.get(b.id);
		if (h === undefined) {
			errors.push(`${b.id}: the row was removed (a ceiling is retired by a waiver, never by deletion)`);
			continue;
		}
		if (typeof b.target === "number" && typeof h.target === "number" && h.target > b.target) errors.push(`${b.id}: target rose from ${b.target} to ${h.target}`);
		if (b.status === "MEASURED" && h.status === "PROPOSED") errors.push(`${b.id}: went back from MEASURED to PROPOSED`);
		if (typeof b.ceiling === "number") {
			if (h.status !== "WAIVED" && typeof h.ceiling !== "number") errors.push(`${b.id}: the ceiling ${b.ceiling} was dropped`);
			else if (typeof h.ceiling === "number" && h.ceiling > b.ceiling) errors.push(`${b.id}: ceiling rose from ${b.ceiling} to ${h.ceiling} (tighten-only)`);
		}
		if (typeof b.first_measurement === "number" && h.first_measurement !== b.first_measurement) errors.push(`${b.id}: first_measurement changed from ${b.first_measurement} to ${h.first_measurement}`);
	}
	// R10's per-route ceilings: only fall, and a row goes only with its route (#9475).
	const headCeilings = new Map((/** @type {Array<Record<string, unknown>>} */ (head.route_bundle_ceilings ?? [])).map((r) => [r.route, r]));
	const headClassified = new Set((/** @type {Array<Record<string, unknown>>} */ (head.route_classes ?? [])).map((c) => c.route));
	for (const b of /** @type {Array<Record<string, unknown>>} */ (base.route_bundle_ceilings ?? [])) {
		const where = `route_bundle_ceilings ${b.route}`;
		const h = headCeilings.get(b.route);
		if (h === undefined) {
			if (headClassified.has(b.route) || String(b.route).startsWith("/_")) errors.push(`${where}: the row was removed while the route still exists`);
			continue;
		}
		if (typeof b.ceiling === "number" && typeof h.ceiling === "number" && h.ceiling > b.ceiling) errors.push(`${where}: ceiling rose from ${b.ceiling} to ${h.ceiling} (tighten-only)`);
		if (h.first_measurement !== b.first_measurement) errors.push(`${where}: first_measurement changed from ${b.first_measurement} to ${h.first_measurement}`);
	}
	return errors;
}

/**
 * What the inventory reads from the file: route → class, and the classes whose lab LCP row is
 * MEASURED (a route has a Web Vitals budget once its class's row has a committed ceiling).
 * @param {Record<string, unknown>} doc
 * @returns {{routeClasses: Map<string, string>, measuredClasses: Set<string>}}
 */
export function routeBudgetFacts(doc) {
	const routeClasses = new Map((/** @type {Array<Record<string, unknown>>} */ (doc.route_classes ?? [])).map((c) => [String(c.route), String(c.class)]));
	const measuredClasses = new Set();
	for (const r of /** @type {Array<Record<string, unknown>>} */ (doc.budgets ?? [])) {
		const m = /^lab-lcp-(.+)$/.exec(String(r.id));
		if (m && r.status === "MEASURED") measuredClasses.add(m[1]);
	}
	return { routeClasses, measuredClasses };
}

/**
 * Read and parse the budgets file under `root`.
 * @param {string} [root]
 * @returns {Record<string, unknown>}
 */
export function loadBudgets(root = ROOT) {
	return parseSubset(readFileSync(path.join(root, BUDGETS_PATH), "utf8"));
}

// ── self-test ──────────────────────────────────────────────────────────────────────────────

/** @returns {number} failures */
function selfTest() {
	let failed = 0;
	const ok = (label, pass) => {
		console.log(`${pass ? "PASS" : "FAIL"} - ${label}`);
		if (!pass) failed++;
	};
	const throws = (fn) => {
		try {
			fn();
			return false;
		} catch {
			return true;
		}
	};
	const real = loadBudgets();
	ok("the committed file validates", validate(real).length === 0);
	ok("the committed file carries every §4.7 row", SPEC_ROWS.every((id) => real.budgets.some((r) => r.id === id)));
	ok("every committed row is PROPOSED until a first measurement lands", real.budgets.every((r) => r.status !== "PROPOSED" || (r.ceiling === null && r.first_measurement === null)));
	const text = readFileSync(path.join(ROOT, BUDGETS_PATH), "utf8");
	ok("the file round-trips through the writer byte for byte", writeSubset(parseSubset(text), leadingComment(text)) === text);

	const row = { id: "x", target: 2500, status: "PROPOSED", first_measurement: null, ceiling: null };
	const first = ratchet(row, 1000);
	ok("a first measurement under the target commits 1.2 × it", first.ceiling === 1200 && first.status === "MEASURED" && first.first_measurement === 1000);
	ok("a first measurement over the target commits the target", ratchet(row, 4000).ceiling === 2500);
	ok("a later, better measurement lowers the ceiling", ratchet(first, 500).ceiling === 600);
	ok("a later, worse measurement never raises it", ratchet(first, 5000).ceiling === 1200);
	ok("a fraction does not drift (CLS 0.08 → 0.096)", ratchet({ ...row, target: 0.1 }, 0.08).ceiling === 0.096);
	ok("a negative measurement is refused", throws(() => ratchet(row, -1)));

	const clone = () => JSON.parse(JSON.stringify(real));
	const noRow = clone();
	noRow.budgets = noRow.budgets.filter((r) => r.id !== "field-lcp");
	ok("a missing §4.7 row is refused", validate(noRow).some((e) => e.startsWith("field-lcp")));
	const empty = clone();
	empty.budgets = [];
	ok("an empty budgets list is refused, not passed", validate(empty).length > 0);
	const ceilingOnProposed = clone();
	ceilingOnProposed.budgets[0].ceiling = 1;
	ok("a PROPOSED row with a ceiling is refused", validate(ceilingOnProposed).length > 0);
	const loose = clone();
	Object.assign(loose.budgets[0], { status: "MEASURED", first_measurement: 1000, ceiling: 1300 });
	ok("a MEASURED ceiling above 1.2 × first is refused", validate(loose).length > 0);
	const waived = clone();
	Object.assign(waived.budgets[0], { status: "WAIVED" });
	ok("a waiver without a name is refused", validate(waived).length > 0);

	const base = clone();
	Object.assign(base.budgets[0], { status: "MEASURED", first_measurement: 1000, ceiling: 1200 });
	const rose = JSON.parse(JSON.stringify(base));
	rose.budgets[0].ceiling = 1250;
	ok("a ceiling that rose against the base is refused", tightenOnly(base, rose).length > 0);
	const fell = JSON.parse(JSON.stringify(base));
	fell.budgets[0].ceiling = 1100;
	ok("a ceiling that fell against the base passes", tightenOnly(base, fell).length === 0);
	const dropped = JSON.parse(JSON.stringify(base));
	dropped.budgets.shift();
	ok("a row removed against the base is refused", tightenOnly(base, dropped).length > 0);
	const reset = JSON.parse(JSON.stringify(base));
	Object.assign(reset.budgets[0], { status: "PROPOSED", first_measurement: null, ceiling: null });
	ok("MEASURED back to PROPOSED is refused", tightenOnly(base, reset).length > 0);
	const targetUp = clone();
	targetUp.budgets[0].target = real.budgets[0].target + 1;
	ok("a target that rose is refused", tightenOnly(real, targetUp).length > 0);

	const r1 = routeRatchet(undefined, "/a", 800);
	ok("a route's first bundle measurement commits 1.2 × it, over the class target", r1.ceiling === 960 && r1.first_measurement === 800);
	ok("a later, smaller bundle lowers the route ceiling", routeRatchet(r1, "/a", 600).ceiling === 720);
	ok("a later, larger bundle never raises it", routeRatchet(r1, "/a", 900).ceiling === 960);
	ok("a zero bundle measurement is refused", throws(() => routeRatchet(undefined, "/a", 0)));
	const withRoutes = clone();
	const aRoute = /** @type {string} */ (withRoutes.route_classes[0].route);
	withRoutes.route_bundle_ceilings = [{ route: aRoute, first_measurement: 800, ceiling: 960 }];
	ok("a route ceiling at 1.2 × its first measurement validates", validate(withRoutes).length === 0);
	const looseRoute = JSON.parse(JSON.stringify(withRoutes));
	looseRoute.route_bundle_ceilings[0].ceiling = 961;
	ok("a route ceiling above 1.2 × its first measurement is refused", validate(looseRoute).length > 0);
	const ghostRoute = JSON.parse(JSON.stringify(withRoutes));
	ghostRoute.route_bundle_ceilings.push({ route: "/no-such-route", first_measurement: 1, ceiling: 1 });
	ok("a route ceiling for an unclassified route is refused", validate(ghostRoute).length > 0);
	const roseRoute = JSON.parse(JSON.stringify(withRoutes));
	roseRoute.route_bundle_ceilings[0].ceiling = 950;
	ok("a route ceiling that fell against the base passes", tightenOnly(withRoutes, roseRoute).length === 0);
	ok("a route ceiling that rose against the base is refused", tightenOnly(roseRoute, withRoutes).length > 0);
	const droppedRoute = JSON.parse(JSON.stringify(withRoutes));
	droppedRoute.route_bundle_ceilings = [];
	ok("a route ceiling dropped while its route exists is refused", tightenOnly(withRoutes, droppedRoute).length > 0);
	droppedRoute.route_classes = droppedRoute.route_classes.filter((c) => c.route !== aRoute);
	ok("...and allowed once the route itself is gone", tightenOnly(withRoutes, droppedRoute).length === 0);
	const remeasured = JSON.parse(JSON.stringify(withRoutes));
	remeasured.route_bundle_ceilings[0].first_measurement = 900;
	ok("a route's first_measurement that changed is refused", tightenOnly(withRoutes, remeasured).length > 0);

	ok("a flow mapping is outside the subset", throws(() => parseSubset("a: {b: 1}\n")));
	ok("an unquoted ' #' is refused rather than read as a comment", throws(() => parseSubset("a: x #y\n")));
	ok("an indented stray line is refused", throws(() => parseSubset("budgets:\n  - id: x\n   bad: 1\n")));
	ok("a duplicate key is refused", throws(() => parseSubset("a: 1\na: 2\n")));
	const facts = routeBudgetFacts({ route_classes: [{ route: "/a", class: "list" }], budgets: [{ id: "lab-lcp-list", status: "MEASURED" }] });
	ok("a classified route in a measured class has a budget", facts.routeClasses.get("/a") === "list" && facts.measuredClasses.has("list"));
	console.log(failed === 0 ? "\nself-test: all passed" : `\nself-test: ${failed} FAILED`);
	return failed === 0 ? 0 : 1;
}

// ── entry ──────────────────────────────────────────────────────────────────────────────────

const USAGE = [
	"Usage: node scripts/exercise/lib/perf-budgets.mjs --check [--base <file>|--base-ref <ref>]",
	"       node scripts/exercise/lib/perf-budgets.mjs --record <id> <measured>",
	"       node scripts/exercise/lib/perf-budgets.mjs --record-routes <file.json>   ({\"<route>\": <kB>, …}, R10's CI line)",
	"       node scripts/exercise/lib/perf-budgets.mjs --self-test",
].join("\n");

/**
 * The base copy for the tighten-only check, or null when the base has no such file yet.
 * @param {string[]} argv
 * @returns {Record<string, unknown>|null}
 */
function readBase(argv) {
	const i = argv.indexOf("--base");
	if (i !== -1) return parseSubset(readFileSync(argv[i + 1], "utf8"));
	const j = argv.indexOf("--base-ref");
	if (j === -1) return null;
	try {
		return parseSubset(execFileSync("git", ["show", `${argv[j + 1]}:${BUDGETS_PATH}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
	} catch (err) {
		const msg = String(/** @type {Error} */ (err).message);
		if (/does not exist|exists on disk, but not in/.test(msg)) return null;
		throw new Error(`cannot read ${BUDGETS_PATH} at ${argv[j + 1]}: ${msg.split("\n")[0]}`);
	}
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const argv = process.argv.slice(2);
	const mode = argv[0];
	try {
		if (mode === "--self-test") process.exit(selfTest());
		if (mode === "--check") {
			const head = loadBudgets();
			const errors = validate(head);
			const base = readBase(argv);
			if (base === null && (argv.includes("--base") || argv.includes("--base-ref"))) {
				console.log(`perf-budgets: the base has no ${BUDGETS_PATH} yet — nothing to tighten against.`);
			}
			if (base !== null) errors.push(...tightenOnly(base, head));
			if (errors.length > 0) {
				console.error(`perf-budgets: ${errors.length} problem(s) in ${BUDGETS_PATH}:`);
				for (const e of errors) console.error(`  - ${e}`);
				process.exit(1);
			}
			const rows = /** @type {Array<Record<string, unknown>>} */ (head.budgets);
			const by = (s) => rows.filter((r) => r.status === s).length;
			console.log(`perf-budgets: ${rows.length} rows — ${by("PROPOSED")} PROPOSED, ${by("MEASURED")} MEASURED, ${by("WAIVED")} WAIVED; ${(/** @type {unknown[]} */ (head.route_classes)).length} routes classified.`);
			process.exit(0);
		}
		if (mode === "--record") {
			const [id, value] = argv.slice(1);
			const file = path.join(ROOT, BUDGETS_PATH);
			const text = readFileSync(file, "utf8");
			const doc = parseSubset(text);
			const rows = /** @type {Array<Record<string, unknown>>} */ (doc.budgets);
			const at = rows.findIndex((r) => r.id === id);
			if (at === -1) throw new Error(`no row ${id}`);
			rows[at] = ratchet(rows[at], Number(value));
			const errors = validate(doc);
			if (errors.length > 0) throw new Error(errors.join("; "));
			writeFileSync(file, writeSubset(doc, leadingComment(text)));
			console.log(`perf-budgets: ${id} → ceiling ${rows[at].ceiling} ${rows[at].unit}`);
			process.exit(0);
		}
		if (mode === "--record-routes") {
			const measured = JSON.parse(readFileSync(argv[1], "utf8"));
			if (measured === null || typeof measured !== "object" || Array.isArray(measured)) throw new Error("--record-routes takes a JSON object of route → kB");
			const file = path.join(ROOT, BUDGETS_PATH);
			const text = readFileSync(file, "utf8");
			const doc = parseSubset(text);
			const rows = new Map((/** @type {Array<Record<string, unknown>>} */ (doc.route_bundle_ceilings ?? [])).map((r) => [String(r.route), r]));
			for (const [route, kB] of Object.entries(measured)) rows.set(route, routeRatchet(rows.get(route), route, Number(kB)));
			doc.route_bundle_ceilings = [...rows.values()].sort((a, b) => String(a.route).localeCompare(String(b.route)));
			const errors = validate(doc);
			if (errors.length > 0) throw new Error(errors.join("; "));
			writeFileSync(file, writeSubset(doc, leadingComment(text)));
			console.log(`perf-budgets: ${Object.keys(measured).length} route ceiling(s) recorded; ${rows.size} routes carry one.`);
			process.exit(0);
		}
		console.error(USAGE);
		process.exit(2);
	} catch (err) {
		console.error(`perf-budgets: ${/** @type {Error} */ (err).message}`);
		process.exit(1);
	}
}
