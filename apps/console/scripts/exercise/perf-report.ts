// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// PX-L8 (#9386): THE CEILINGS REPORT — every §4.7 row of apps/console/perf-budgets.yaml, each with its
// source and either a number or NOT MEASURED (the issue's acceptance), against its committed ceiling
// or, while the row is PROPOSED, its target.
//
//   tsx scripts/exercise/perf-report.ts --in <measure.json> [--in …] [--in-dir <dir>]
//       [--md <report.md>] [--json <report.json>] [--record]
//   tsx scripts/exercise/perf-report.ts --self-test
//
// INPUTS are measurement files (perf-measure.ts, schema alethia.perf-measure/v1) from any collector:
// perf-api.ts, perf-cli.ts, perf-jobs.ts and scripts/exercise/rum-read.mjs today, and the other units'
// collectors when they write one. A row no file measured is NOT MEASURED, and the report names the
// collector that owns it (SOURCES below), so "not measured" always says who measures it and where.
// Two files measuring one row is refused: which number counts would be a guess.
//
// THE R10 BUNDLE ROWS are read from the budgets file itself: #9475 recorded a MEASURED ceiling per
// route in `route_bundle_ceilings`, and by the maintainer's ruling (2026-12-16) the two class rows keep
// their long-term targets and are not recorded. The report shows the worst route of each class as the
// row's measurement, and never offers to record it.
//
// VERDICTS. `within` / `over` compare the measurement with the ceiling, or with the target while the
// row is PROPOSED. The report never fails the run: the exercise's performance legs report (ruling
// D2), and "a ceiling fails only on two consecutive nightly misses" (the lab rule) is the release
// gate's business, not one night's. The exit code is 0 unless an input is malformed.
//
// --record applies D4 through the budgets file's own writer, one row at a time
// (`node scripts/exercise/lib/perf-budgets.mjs --record <id> <value>`): the first measurement commits
// min(target, 1.2 × measured), a later one may only lower it. Without --record the report lists the
// exact commands. Recording is a commit a person or an agent makes from a run's numbers; CI never
// writes the file.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBudgets, ratchet, SPEC_ROWS } from "../../../../scripts/exercise/lib/perf-budgets.mjs";
import { check, type MeasureFile, type MeasureRow, option, parseMeasureFile, round3, selfTestMeasure } from "./perf-measure";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..", "..");

/** Who measures each row, and where. Every SPEC_ROWS id has one (the self-test holds it). */
export const SOURCES: Record<string, string> = {
	"field-lcp": "scripts/exercise/rum-read.mjs: PostHog web_vitals, 28 days, worst route p75 with at least 50 samples",
	"field-inp": "scripts/exercise/rum-read.mjs: PostHog web_vitals, 28 days, worst route p75 with at least 50 samples",
	"field-cls": "scripts/exercise/rum-read.mjs: PostHog web_vitals, 28 days, worst route p75 with at least 50 samples",
	"field-ttfb": "scripts/exercise/rum-read.mjs: PostHog web_vitals, 28 days, worst route p75 with at least 50 samples",
	"lab-lcp-list": "PX-L1 (#9379): R9 in the release gate's audit leg",
	"lab-lcp-detail": "PX-L1 (#9379): R9 in the release gate's audit leg",
	"lab-lcp-canvas": "PX-L1 (#9379): R9 in the release gate's audit leg",
	"lab-interactive": "PX-L1 (#9379): R7 in the release gate's audit leg",
	"bundle-first-load-shell": "R10 per-route ceilings in perf-budgets.yaml (apps/console/scripts/bundle-budget.mjs, CI build)",
	"bundle-first-load-canvas": "R10 per-route ceilings in perf-budgets.yaml (apps/console/scripts/bundle-budget.mjs, CI build)",
	"canvas-drag-frame": "PX-L2: the canvas exercise at 200 nodes",
	"canvas-connect-to-render": "PX-L2: the canvas exercise at 200 nodes",
	"canvas-undo": "PX-L2: the canvas exercise at 200 nodes",
	"realtime-visible-elsewhere": "PX-L5: API model tests and charter C9",
	"api-cli-read": "apps/console/scripts/exercise/perf-api.ts: static GET /api/cli routes on the CLI matrix's ephemeral console",
	"api-cli-write": "apps/console/scripts/exercise/perf-api.ts: token mint and revoke on the CLI matrix's ephemeral console",
	"api-mcp-tools-list": "PX-L4: the MCP matrix (exercise-mcp-nightly.yml)",
	"api-mcp-read-tool": "PX-L4: the MCP matrix (exercise-mcp-nightly.yml)",
	"cli-help-cold-start": "apps/console/scripts/exercise/perf-cli.ts: the built binary, fresh HOME",
	"cli-read-wall": "apps/console/scripts/exercise/perf-cli.ts: the CLI matrix's substrate 2 report, read commands",
	"queue-claim-warm": "apps/console/scripts/exercise/perf-jobs.ts --source prod: scripts/exercise/job-latency.sql, read-only",
	"queue-claim-cold": "apps/console/scripts/exercise/perf-jobs.ts --source prod: scripts/exercise/job-latency.sql, read-only",
	"job-plan": "apps/console/scripts/exercise/perf-jobs.ts --source prod: scripts/exercise/job-latency.sql, read-only",
	"recovery-stuck-job": "PX-L5: API model tests",
};
// The DEPLOY / DESTROY floor rows, one per cloud: read from the spec's row list rather than typed here.
for (const id of SPEC_ROWS) {
	if (/^job-(deploy|destroy)-/.test(id)) SOURCES[id] = "apps/console/scripts/exercise/perf-jobs.ts --source floor: job-latency.sql on the e2e nightly floor run's own database";
}

/** A budget row, as much of it as the report reads. */
interface Budget {
	id: string;
	what: string;
	metric: string;
	stat: string;
	unit: string;
	target: number;
	status: string;
	ceiling: number | null;
}

/** One line of the report. */
export interface ReportLine {
	id: string;
	what: string;
	unit: string;
	stat: string;
	target: number;
	status: string;
	ceiling: number | null;
	measured: number | null;
	samples: number;
	verdict: "within" | "over" | "NOT MEASURED";
	source: string;
	/** Where the number came from: a collector's name, or why there is none. */
	from: string;
	/** The ceiling D4 would commit from this measurement, when it differs from the file's. */
	would_record: number | null;
	recordable: boolean;
}

/** Narrow an unknown to a plain object. */
function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The budget rows of a parsed budgets document. */
export function budgetsOf(doc: Record<string, unknown>): Budget[] {
	const rows = doc.budgets;
	if (!Array.isArray(rows)) throw new Error("perf-budgets.yaml has no budgets list");
	const out: Budget[] = [];
	for (const r of rows) {
		if (!isObject(r)) continue;
		const { id, what, metric, stat, unit, target, status, ceiling } = r;
		if (typeof id !== "string" || typeof target !== "number" || typeof unit !== "string") throw new Error(`a budget row is malformed: ${JSON.stringify(r)}`);
		out.push({ id, what: String(what), metric: String(metric), stat: String(stat), unit, target, status: String(status), ceiling: typeof ceiling === "number" ? ceiling : null });
	}
	return out;
}

/** The worst R10 route measurement per class, from `route_bundle_ceilings` and `route_classes`. */
export function bundleWorst(doc: Record<string, unknown>): { shell: { kB: number; route: string } | null; canvas: { kB: number; route: string } | null } {
	const classes = new Map<string, string>();
	if (Array.isArray(doc.route_classes)) {
		for (const r of doc.route_classes) if (isObject(r) && typeof r.route === "string" && typeof r.class === "string") classes.set(r.route, r.class);
	}
	let shell: { kB: number; route: string } | null = null;
	let canvas: { kB: number; route: string } | null = null;
	if (Array.isArray(doc.route_bundle_ceilings)) {
		for (const r of doc.route_bundle_ceilings) {
			if (!isObject(r) || typeof r.route !== "string" || typeof r.first_measurement !== "number") continue;
			const hit = { kB: r.first_measurement, route: r.route };
			if (classes.get(r.route) === "canvas") {
				if (canvas === null || hit.kB > canvas.kB) canvas = hit;
			} else if (shell === null || hit.kB > shell.kB) {
				shell = hit;
			}
		}
	}
	return { shell, canvas };
}

/** Build the report from the budgets document and the measurement files. */
export function buildReport(doc: Record<string, unknown>, files: readonly MeasureFile[]): ReportLine[] {
	const budgets = new Map(budgetsOf(doc).map((b) => [b.id, b]));
	const byId = new Map<string, { row: MeasureRow; source: string }>();
	for (const f of files) {
		for (const row of f.rows) {
			const prior = byId.get(row.id);
			if (prior !== undefined) throw new Error(`${row.id} is measured by both ${prior.source} and ${f.source}`);
			byId.set(row.id, { row, source: f.source });
		}
	}
	for (const id of byId.keys()) if (!budgets.has(id)) throw new Error(`a measurement names ${id}, which perf-budgets.yaml does not have`);
	const worst = bundleWorst(doc);
	const lines: ReportLine[] = [];
	for (const id of SPEC_ROWS) {
		const b = budgets.get(id);
		if (b === undefined) throw new Error(`perf-budgets.yaml has no row ${id}`);
		const base = { id, what: `${b.what}: ${b.metric}`, unit: b.unit, stat: b.stat, target: b.target, status: b.status, ceiling: b.ceiling, source: SOURCES[id] ?? "no source declared" };
		const limit = b.ceiling ?? b.target;
		const bundle = id === "bundle-first-load-shell" ? worst.shell : id === "bundle-first-load-canvas" ? worst.canvas : undefined;
		if (bundle !== undefined) {
			lines.push(
				bundle === null
					? { ...base, measured: null, samples: 0, verdict: "NOT MEASURED", from: "no route of this class has an R10 ceiling yet", would_record: null, recordable: false }
					: { ...base, measured: bundle.kB, samples: 1, verdict: bundle.kB <= limit ? "within" : "over", from: `worst route ${bundle.route} (per-route ceilings, #9475; the class target is not a beta gate)`, would_record: null, recordable: false },
			);
			continue;
		}
		const hit = byId.get(id);
		if (hit === undefined || hit.row.status === "NOT_MEASURED" || hit.row.value === null) {
			lines.push({ ...base, measured: null, samples: hit?.row.samples ?? 0, verdict: "NOT MEASURED", from: hit === undefined ? "no measurement file for this row in this run" : `${hit.source}: ${hit.row.reason ?? ""}`, would_record: null, recordable: false });
			continue;
		}
		if (hit.row.unit !== b.unit) throw new Error(`${id}: ${hit.source} measured in ${hit.row.unit}, the budget row is in ${b.unit}`);
		const value = hit.row.value;
		const next = ratchet(Array.isArray(doc.budgets) ? findRow(doc.budgets, id) : {}, value);
		const nextCeiling = typeof next.ceiling === "number" ? round3(next.ceiling) : null;
		const changes = b.status !== "WAIVED" && nextCeiling !== null && nextCeiling !== b.ceiling;
		lines.push({ ...base, measured: value, samples: hit.row.samples, verdict: value <= limit ? "within" : "over", from: hit.source, would_record: changes ? nextCeiling : null, recordable: changes });
	}
	return lines;
}

/** The raw budget row with `id`, for the ratchet. */
function findRow(rows: unknown[], id: string): Record<string, unknown> {
	for (const r of rows) if (isObject(r) && r.id === id) return r;
	throw new Error(`no row ${id}`);
}

/** Format a number with its unit for the table. */
function fmt(v: number | null, unit: string): string {
	if (v === null) return "—";
	return `${round3(v)} ${unit}`;
}

/** The report as Markdown: one table, then the record commands. */
export function renderMarkdown(lines: readonly ReportLine[], files: readonly MeasureFile[]): string {
	const measuredCount = lines.filter((l) => l.verdict !== "NOT MEASURED").length;
	const over = lines.filter((l) => l.verdict === "over");
	const out: string[] = [];
	out.push("### Performance ceilings (spec §4.7)", "");
	out.push(`${measuredCount} of ${lines.length} rows measured; ${over.length} over their ceiling or target. Inputs: ${files.map((f) => `${f.source} (${f.collected_at})`).join(", ") || "none"}.`, "");
	out.push("| Row | Metric | Stat | Target | Ceiling | Measured | Verdict | Source |", "|---|---|---|---|---|---|---|---|");
	for (const l of lines) {
		const measuredCell = l.verdict === "NOT MEASURED" ? `NOT MEASURED (${l.from})` : `${fmt(l.measured, l.unit)} (n=${l.samples})`;
		out.push(`| \`${l.id}\` | ${l.what} | ${l.stat} | ${fmt(l.target, l.unit)} | ${l.ceiling === null ? `— (${l.status})` : fmt(l.ceiling, l.unit)} | ${measuredCell} | ${l.verdict} | ${l.source} |`);
	}
	const rec = lines.filter((l) => l.recordable);
	if (rec.length > 0) {
		out.push("", "Ceilings D4 would commit from this run (`min(target, 1.2 × measured)`, tighten-only). Record them with:", "", "```");
		for (const l of rec) out.push(`node scripts/exercise/lib/perf-budgets.mjs --record ${l.id} ${l.measured}   # → ceiling ${l.would_record} ${l.unit}`);
		out.push("```");
	}
	return `${out.join("\n")}\n`;
}

/** Every *.json under `dir`, recursively. */
function jsonFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir).sort()) {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) out.push(...jsonFiles(full));
		else if (name.endsWith(".json")) out.push(full);
	}
	return out;
}

/** Self-test over the real budgets file and planted measurements. */
function selfTest(): number {
	let failures = selfTestMeasure();
	const doc = loadBudgets();
	failures += check("every §4.7 row has a declared source", SPEC_ROWS.every((id) => typeof SOURCES[id] === "string" && SOURCES[id] !== ""));
	failures += check("no source is declared for a row the spec does not have", Object.keys(SOURCES).every((id) => SPEC_ROWS.includes(id)));
	const empty = buildReport(doc, []);
	failures += check("with no input every row is present", empty.length === SPEC_ROWS.length);
	failures += check("with no input a collector row is NOT MEASURED and names why", empty.find((l) => l.id === "api-cli-read")?.from === "no measurement file for this row in this run");
	const shell = empty.find((l) => l.id === "bundle-first-load-shell");
	failures += check("the R10 shell row reads the worst per-route measurement and is not recordable", shell?.verdict !== "NOT MEASURED" && shell?.recordable === false && (shell?.measured ?? 0) > 0);
	const file: MeasureFile = {
		schema: "alethia.perf-measure/v1",
		source: "planted",
		collected_at: "2026-12-16T00:00:00Z",
		context: {},
		rows: [
			{ id: "api-cli-read", status: "MEASURED", value: 100, unit: "ms", samples: 10, reason: null, detail: [] },
			{ id: "api-cli-write", status: "MEASURED", value: 900, unit: "ms", samples: 10, reason: null, detail: [] },
			{ id: "job-plan", status: "NOT_MEASURED", value: null, unit: "s", samples: 0, reason: "not configured", detail: [] },
		],
	};
	const lines = buildReport(doc, [file]);
	const read = lines.find((l) => l.id === "api-cli-read");
	const readBudget = budgetsOf(doc).find((b) => b.id === "api-cli-read");
	const expected = readBudget?.status === "PROPOSED" ? 120 : null;
	failures += check("a first measurement would commit min(target, 1.2 × measured) = 120", expected === null || (read?.would_record === 120 && read.recordable));
	const write = lines.find((l) => l.id === "api-cli-write");
	failures += check("a measurement over the target reads over", write?.verdict === "over");
	failures += check("a NOT_MEASURED row carries its collector's reason", lines.find((l) => l.id === "job-plan")?.from === "planted: not configured");
	let threw = false;
	try {
		buildReport(doc, [file, { ...file, source: "again" }]);
	} catch {
		threw = true;
	}
	failures += check("two files measuring one row are refused", threw);
	threw = false;
	try {
		buildReport(doc, [{ ...file, rows: [{ id: "api-cli-read", status: "MEASURED", value: 1, unit: "s", samples: 1, reason: null, detail: [] }] }]);
	} catch {
		threw = true;
	}
	failures += check("a unit that is not the row's is refused", threw);
	const md = renderMarkdown(lines, [file]);
	failures += check("the markdown has a line per row", SPEC_ROWS.every((id) => md.includes(`\`${id}\``)));
	return failures;
}

/** Entry point. */
function main(argv: string[]): number {
	if (argv.includes("--self-test")) return selfTest();
	const paths: string[] = [];
	argv.forEach((a, i) => {
		const next = argv[i + 1];
		if (a === "--in" && next !== undefined) paths.push(next);
	});
	const dir = option(argv, "--in-dir");
	if (dir !== undefined) paths.push(...jsonFiles(dir));
	const files = paths.map((p) => parseMeasureFile(readFileSync(p, "utf8"), p));
	const doc = loadBudgets();
	const lines = buildReport(doc, files);
	const md = renderMarkdown(lines, files);
	const mdOut = option(argv, "--md");
	const jsonOut = option(argv, "--json");
	if (mdOut !== undefined) writeFileSync(mdOut, md);
	if (jsonOut !== undefined) writeFileSync(jsonOut, `${JSON.stringify({ schema: "alethia.perf-report/v1", inputs: files.map((f) => ({ source: f.source, collected_at: f.collected_at, context: f.context })), rows: lines }, null, 2)}\n`);
	if (mdOut === undefined) process.stdout.write(md);
	if (argv.includes("--record")) {
		for (const l of lines) {
			if (!l.recordable || l.measured === null) continue;
			execFileSync("node", [path.join(ROOT, "scripts/exercise/lib/perf-budgets.mjs"), "--record", l.id, String(l.measured)], { cwd: ROOT, stdio: "inherit" });
		}
	}
	return 0;
}

try {
	process.exit(main(process.argv.slice(2)));
} catch (err: unknown) {
	console.error(`perf-report: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
