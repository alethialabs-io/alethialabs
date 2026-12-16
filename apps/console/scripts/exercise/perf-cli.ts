// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// PX-L8 (#9386): the CLI's own timings — rows `cli-help-cold-start` (`alethia --help`, ≤ 150 ms
// p95) and `cli-read-wall` (read commands, ≤ 1.5 s p95) of apps/console/perf-budgets.yaml (§4.7).
//
//   tsx scripts/exercise/perf-cli.ts --binary <alethia> --report <cli-matrix-substrate-2.json> --out <file.json>
//       [--catalog <alethia mcp -o json output>] [--samples 21] [--rounds 3]
//   tsx scripts/exercise/perf-cli.ts --self-test
//
// WHERE IT RUNS. In the CLI matrix's substrate 2 job (.github/workflows/exercise-cli-nightly.yml),
// after the matrix ran the built binary against the ephemeral console.
//
// `cli-help-cold-start` runs the binary with `--help` `--samples` times per round in a fresh, empty
// HOME with ALETHIA_NO_UPDATE_CHECK=1, so no run reads a config another left or asks the network for
// a newer release, and times each from spawn to exit. That is the wall time a person waits, process
// start included. The value is the median of the rounds' p95s (the lab rule).
//
// `cli-read-wall` reads the matrix's own report rather than running anything again: every `valid`
// and `json` case of a READ command that exited 0 and did not time out, each run's `millis`. Which
// commands are reads is the CLI's own answer, not a list kept here: `alethia mcp --tools destructive
// -o json` prints the catalog with `read_only` per command (the registry's `Mutates`, negated). A
// command the catalog does not list (offered at no tool set) is counted in the detail and left out,
// rather than guessed. The matrix runs once a night, so this row is one run's p95, not a median of
// three; the report says so.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
	check,
	type MeasureDetail,
	type MeasureRow,
	measured,
	measureFile,
	median,
	notMeasured,
	option,
	percentile,
	selfTestMeasure,
	writeMeasureFile,
} from "./perf-measure";

/** The classes of matrix case whose successful runs are a read command doing its job. */
const READ_CLASSES = new Set(["valid", "json"]);

/** One case result, as much of it as this collector reads. */
export interface CaseRun {
	command: string;
	class: string;
	millis: number;
	exit: number;
	timedOut: boolean;
}

/** Narrow an unknown to a plain object. */
function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Every run of every case in a matrix report (schema alethia.cli-matrix-report/v1).
 * Refuses another schema: a report read wrong is a number nobody checked.
 */
export function caseRuns(reportText: string): CaseRun[] {
	const raw: unknown = JSON.parse(reportText);
	if (!isObject(raw) || raw.schema !== "alethia.cli-matrix-report/v1") throw new Error("the matrix report is not alethia.cli-matrix-report/v1");
	if (!Array.isArray(raw.results)) throw new Error("the matrix report has no results");
	const out: CaseRun[] = [];
	for (const res of raw.results) {
		if (!isObject(res) || !isObject(res.case) || !Array.isArray(res.outcomes)) continue;
		const { command, class: cls } = res.case;
		if (typeof command !== "string" || typeof cls !== "string") continue;
		for (const o of res.outcomes) {
			if (!isObject(o) || typeof o.millis !== "number" || typeof o.exit !== "number") continue;
			out.push({ command, class: cls, millis: o.millis, exit: o.exit, timedOut: o.timed_out === true });
		}
	}
	return out;
}

/**
 * Which commands are reads, from `alethia mcp -o json`'s catalog: command path (root name dropped)
 * → read_only.
 */
export function readOnlyByCommand(catalogText: string): Map<string, boolean> {
	const raw: unknown = JSON.parse(catalogText);
	if (!isObject(raw) || !Array.isArray(raw.catalog)) throw new Error("the MCP catalog has no `catalog` list");
	const out = new Map<string, boolean>();
	for (const t of raw.catalog) {
		if (!isObject(t) || typeof t.command !== "string" || typeof t.read_only !== "boolean") continue;
		const words = t.command.trim().split(/\s+/);
		out.set(words.slice(1).join(" "), t.read_only);
	}
	if (out.size === 0) throw new Error("the MCP catalog lists no command");
	return out;
}

/** Build `cli-read-wall` from the matrix's runs and the CLI's read/write answer. */
export function readWallRow(runs: readonly CaseRun[], readOnly: ReadonlyMap<string, boolean>): MeasureRow {
	const byCommand = new Map<string, number[]>();
	const unclassified = new Set<string>();
	for (const r of runs) {
		if (!READ_CLASSES.has(r.class) || r.exit !== 0 || r.timedOut) continue;
		const ro = readOnly.get(r.command);
		if (ro === undefined) {
			unclassified.add(r.command);
			continue;
		}
		if (!ro) continue;
		const list = byCommand.get(r.command) ?? [];
		list.push(r.millis);
		byCommand.set(r.command, list);
	}
	const all = [...byCommand.values()].flat();
	const detail: MeasureDetail[] = [...byCommand.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([command, ms]) => ({ key: `alethia ${command}`, value: percentile(ms, 0.95), samples: ms.length }));
	if (unclassified.size > 0) {
		detail.push({ key: "not classified", value: null, samples: unclassified.size, note: `offered at no MCP tool set, so not known to be reads: ${[...unclassified].sort().join(", ")}` });
	}
	const p95 = percentile(all, 0.95);
	if (p95 === null) return notMeasured("cli-read-wall", "ms", "the matrix report has no successful run of a read command", 0, detail);
	return measured("cli-read-wall", "ms", p95, all.length, detail);
}

/**
 * The environment the binary runs in: this process's, with a fresh HOME, the update check off, and
 * every other ALETHIA_* variable removed so no token, origin or agent switch leaks into the timing.
 */
export function cliEnv(home: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
	for (const key of Object.keys(env)) if (key.startsWith("ALETHIA_")) delete env[key];
	env.ALETHIA_NO_UPDATE_CHECK = "1";
	return env;
}

/** Time `--help` cold starts: `samples` runs per round, each in a fresh HOME. */
function helpTimings(binary: string, samples: number, rounds: number): number[][] {
	const perRound: number[][] = [];
	for (let round = 0; round < rounds; round++) {
		const these: number[] = [];
		for (let i = 0; i < samples; i++) {
			const home = mkdtempSync(path.join(tmpdir(), "perf-cli-"));
			try {
				const started = performance.now();
				const res = spawnSync(binary, ["--help"], { env: cliEnv(home), stdio: "ignore" });
				const ms = performance.now() - started;
				if (res.status !== 0) throw new Error(`\`${path.basename(binary)} --help\` exited ${String(res.status)}`);
				these.push(ms);
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		}
		perRound.push(these);
	}
	return perRound;
}

/** Build `cli-help-cold-start` from the rounds' timings. */
export function helpRow(perRound: readonly (readonly number[])[]): MeasureRow {
	const p95s = perRound.map((r) => percentile(r, 0.95)).filter((p): p is number => p !== null);
	const value = median(p95s);
	const samples = perRound.reduce((n, r) => n + r.length, 0);
	const detail: MeasureDetail[] = perRound.map((r, i) => ({ key: `round ${i + 1}`, value: percentile(r, 0.95), samples: r.length }));
	if (value === null) return notMeasured("cli-help-cold-start", "ms", "no `--help` run completed", 0, detail);
	return measured("cli-help-cold-start", "ms", value, samples, detail);
}

/** Self-test over planted reports and catalogs. */
function selfTest(): number {
	let failures = selfTestMeasure();
	const report = JSON.stringify({
		schema: "alethia.cli-matrix-report/v1",
		results: [
			{ case: { command: "project list", class: "valid" }, outcomes: [{ exit: 0, millis: 40 }] },
			{ case: { command: "project list", class: "json" }, outcomes: [{ exit: 0, millis: 60 }] },
			{ case: { command: "project list", class: "not_found" }, outcomes: [{ exit: 4, millis: 9 }] },
			{ case: { command: "project create", class: "valid" }, outcomes: [{ exit: 0, millis: 900 }] },
			{ case: { command: "member list", class: "valid" }, outcomes: [{ exit: 0, millis: 5000 }] },
			{ case: { command: "env show", class: "valid" }, outcomes: [{ exit: 1, millis: 7000 }] },
			{ case: { command: "env show", class: "valid" }, outcomes: [{ exit: 0, millis: 80, timed_out: true }] },
		],
	});
	const catalog = JSON.stringify({
		catalog: [
			{ command: "alethia project list", read_only: true },
			{ command: "alethia project create", read_only: false },
			{ command: "alethia env show", read_only: true },
		],
	});
	const row = readWallRow(caseRuns(report), readOnlyByCommand(catalog));
	failures += check("read wall: only read commands' successful valid/json runs (p95 of [40, 60] = 60)", row.status === "MEASURED" && row.value === 60 && row.samples === 2);
	failures += check("a write command is left out", !row.detail.some((d) => d.key === "alethia project create"));
	failures += check("an unclassified command is named, not guessed", row.detail.some((d) => d.key === "not classified" && d.note?.includes("member list") === true));
	failures += check("no successful read run is NOT_MEASURED", readWallRow([], readOnlyByCommand(catalog)).status === "NOT_MEASURED");
	let threw = false;
	try {
		caseRuns(JSON.stringify({ schema: "other/v1", results: [] }));
	} catch {
		threw = true;
	}
	failures += check("refuses a report of another schema", threw);
	const env = cliEnv("/tmp/x");
	failures += check("the binary's environment keeps no ALETHIA_* but the update switch", env.HOME === "/tmp/x" && env.ALETHIA_NO_UPDATE_CHECK === "1" && Object.keys(env).filter((k) => k.startsWith("ALETHIA_")).length === 1);
	const help = helpRow([[10, 12, 30], [11, 11, 11], [50, 9, 9]]);
	failures += check("help: median of round p95s [30, 11, 50] = 30", help.value === 30 && help.samples === 9);
	return failures;
}

/** Entry point. */
function main(argv: string[]): number {
	if (argv.includes("--self-test")) return selfTest();
	const out = option(argv, "--out");
	const binary = option(argv, "--binary", process.env.ALETHIA_MATRIX_BINARY);
	const reportPath = option(argv, "--report");
	if (out === undefined) throw new Error("usage: perf-cli.ts --binary <alethia> --report <substrate-2.json> --out <file.json> | --self-test");
	const samples = Number(option(argv, "--samples", "21"));
	const rounds = Number(option(argv, "--rounds", "3"));
	const rows: MeasureRow[] = [];

	if (binary === undefined || binary === "") {
		rows.push(notMeasured("cli-help-cold-start", "ms", "no binary: pass --binary or set ALETHIA_MATRIX_BINARY"));
		rows.push(notMeasured("cli-read-wall", "ms", "no binary to ask which commands are reads"));
	} else {
		rows.push(helpRow(helpTimings(binary, samples, rounds)));
		const catalogPath = option(argv, "--catalog");
		let catalogText: string;
		if (catalogPath !== undefined) {
			catalogText = readFileSync(catalogPath, "utf8");
		} else {
			const home = mkdtempSync(path.join(tmpdir(), "perf-cli-"));
			try {
				const res = spawnSync(binary, ["mcp", "--tools", "destructive", "-o", "json"], { env: cliEnv(home), encoding: "utf8" });
				if (res.status !== 0) throw new Error(`\`alethia mcp --tools destructive -o json\` exited ${String(res.status)}`);
				catalogText = res.stdout;
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		}
		if (reportPath === undefined) {
			rows.push(notMeasured("cli-read-wall", "ms", "no matrix report: pass --report <cli-matrix-substrate-2.json>"));
		} else {
			rows.push(readWallRow(caseRuns(readFileSync(reportPath, "utf8")), readOnlyByCommand(catalogText)));
		}
	}
	writeMeasureFile(out, measureFile("perf-cli", { binary: binary === undefined ? null : path.basename(binary), help_samples_per_round: samples, rounds }, rows));
	for (const r of rows) console.log(`perf-cli: ${r.id} ${r.status === "MEASURED" ? `${r.value} ${r.unit} (${r.samples} samples)` : `NOT MEASURED — ${r.reason}`}`);
	return 0;
}

try {
	process.exit(main(process.argv.slice(2)));
} catch (err: unknown) {
	console.error(`perf-cli: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
