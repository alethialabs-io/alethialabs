// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE MEASUREMENT FILE every performance collector writes (PX-L8, #9386; spec §4.7, ruling D4).
//
// A collector measures one or more rows of apps/console/perf-budgets.yaml and writes ONE JSON file:
//
//   { "schema": "alethia.perf-measure/v1", "source": "perf-api", "collected_at": "<ISO>",
//     "context": { … what was measured against, never a credential … },
//     "rows": [ { "id": "api-cli-read", "status": "MEASURED", "value": 41, "unit": "ms",
//                 "samples": 630, "reason": null, "detail": [ … ] }, … ] }
//
// A row is either MEASURED, with a finite non-negative value in the budget row's own unit, or
// NOT_MEASURED, with a reason a person can act on. There is no third state: a collector that could
// not measure says why rather than writing 0 or leaving the row out, so the ceilings report
// (perf-report.ts) can show every §4.7 row as a number or NOT MEASURED.
//
// The other exercise units (PX-L1, PX-L2, PX-L4, PX-L5) write the same file for their rows, and the
// report reads them all. scripts/exercise/rum-read.mjs writes it too, from plain JavaScript; this
// module's `parseMeasureFile` is what holds both writers to one shape.
//
// Percentiles are NEAREST-RANK everywhere (the value at rank ceil(q × n)), the same definition
// job-latency.sql gets from percentile_disc. A percentile of nothing is `null`, never 0.

import { writeFileSync } from "node:fs";

export const MEASURE_SCHEMA = "alethia.perf-measure/v1";

/** One row's result in a measurement file. */
export interface MeasureRow {
	/** The perf-budgets.yaml row id. */
	id: string;
	status: "MEASURED" | "NOT_MEASURED";
	/** The measured value in `unit`; null exactly when NOT_MEASURED. */
	value: number | null;
	/** The budget row's unit: ms, s, kB or score. */
	unit: string;
	/** How many observations the value summarises. */
	samples: number;
	/** Why the row is NOT_MEASURED; null when MEASURED. */
	reason: string | null;
	/** Per-route, per-command or per-cloud breakdown, for a person reading the report. */
	detail: MeasureDetail[];
}

/** One line of a row's breakdown. */
export interface MeasureDetail {
	/** What the line is about: a route, a command, a cloud. */
	key: string;
	value: number | null;
	samples: number;
	note?: string;
}

/** A whole measurement file. */
export interface MeasureFile {
	schema: string;
	/** The collector that wrote it: perf-api, perf-cli, perf-jobs, rum-read, … */
	source: string;
	collected_at: string;
	/** What was measured against. Never a credential, a token or a URL with one in it. */
	context: Record<string, string | number | boolean | null>;
	rows: MeasureRow[];
}

/**
 * The nearest-rank percentile of `values`: the value at rank ceil(q × n) of the sorted list.
 * @returns null for an empty list
 */
export function percentile(values: readonly number[], q: number): number | null {
	if (values.length === 0) return null;
	if (!(q > 0 && q <= 1)) throw new Error(`a percentile must be in (0, 1], got ${q}`);
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil(q * sorted.length);
	return sorted[Math.max(0, rank - 1)] ?? null;
}

/** The median of `values` (nearest-rank p50); null for an empty list. */
export function median(values: readonly number[]): number | null {
	return percentile(values, 0.5);
}

/** Round to three decimals, the precision perf-budgets.yaml keeps. */
export function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

/** A MEASURED row. */
export function measured(id: string, unit: string, value: number, samples: number, detail: MeasureDetail[] = []): MeasureRow {
	if (!Number.isFinite(value) || value < 0) throw new Error(`${id}: a measurement must be a finite non-negative number, got ${value}`);
	return { id, status: "MEASURED", value: round3(value), unit, samples, reason: null, detail };
}

/** A NOT_MEASURED row, with the reason a person can act on. */
export function notMeasured(id: string, unit: string, reason: string, samples = 0, detail: MeasureDetail[] = []): MeasureRow {
	if (reason.trim() === "") throw new Error(`${id}: NOT_MEASURED needs a reason`);
	return { id, status: "NOT_MEASURED", value: null, unit, samples, reason, detail };
}

/** Assemble a measurement file. */
export function measureFile(source: string, context: MeasureFile["context"], rows: MeasureRow[]): MeasureFile {
	return { schema: MEASURE_SCHEMA, source, collected_at: new Date().toISOString(), context, rows };
}

/** Write a measurement file as indented JSON. */
export function writeMeasureFile(path: string, file: MeasureFile): void {
	writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}

/** Narrow an unknown to a plain object. */
function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Read a context value, keeping only scalars. */
function contextOf(v: unknown): MeasureFile["context"] {
	const out: MeasureFile["context"] = {};
	if (!isObject(v)) return out;
	for (const [k, x] of Object.entries(v)) {
		if (typeof x === "string" || typeof x === "number" || typeof x === "boolean" || x === null) out[k] = x;
	}
	return out;
}

/** Read one detail line, or explain why it is malformed. */
function detailOf(v: unknown, where: string): MeasureDetail {
	if (!isObject(v)) throw new Error(`${where}: a detail line must be an object`);
	const { key, value, samples, note } = v;
	if (typeof key !== "string") throw new Error(`${where}: detail.key must be a string`);
	if (!(value === null || (typeof value === "number" && Number.isFinite(value)))) throw new Error(`${where}: detail.value must be a number or null`);
	if (typeof samples !== "number") throw new Error(`${where}: detail.samples must be a number`);
	const line: MeasureDetail = { key, value, samples };
	if (typeof note === "string") line.note = note;
	return line;
}

/** Read one row, or explain why it is malformed. */
function rowOf(v: unknown, where: string): MeasureRow {
	if (!isObject(v)) throw new Error(`${where}: a row must be an object`);
	const { id, status, value, unit, samples, reason, detail } = v;
	if (typeof id !== "string" || id === "") throw new Error(`${where}: row.id must be a non-empty string`);
	if (typeof unit !== "string") throw new Error(`${where} ${id}: row.unit must be a string`);
	if (typeof samples !== "number" || samples < 0) throw new Error(`${where} ${id}: row.samples must be a non-negative number`);
	const lines = Array.isArray(detail) ? detail.map((d, i) => detailOf(d, `${where} ${id} detail[${i}]`)) : [];
	if (status === "MEASURED") {
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${where} ${id}: a MEASURED row needs a finite non-negative value`);
		if (reason !== null && reason !== undefined) throw new Error(`${where} ${id}: a MEASURED row carries no reason`);
		return { id, status, value, unit, samples, reason: null, detail: lines };
	}
	if (status === "NOT_MEASURED") {
		if (value !== null) throw new Error(`${where} ${id}: a NOT_MEASURED row has value null, not ${String(value)}`);
		if (typeof reason !== "string" || reason.trim() === "") throw new Error(`${where} ${id}: a NOT_MEASURED row needs a reason`);
		return { id, status, value: null, unit, samples, reason, detail: lines };
	}
	throw new Error(`${where} ${id}: row.status must be MEASURED or NOT_MEASURED, got ${String(status)}`);
}

/**
 * Parse and validate a measurement file's JSON. Refuses rather than half-reads: a row read short is
 * a number nobody checked.
 */
export function parseMeasureFile(text: string, where = "measurement file"): MeasureFile {
	const raw: unknown = JSON.parse(text);
	if (!isObject(raw)) throw new Error(`${where}: not a JSON object`);
	if (raw.schema !== MEASURE_SCHEMA) throw new Error(`${where}: schema must be ${MEASURE_SCHEMA}, got ${String(raw.schema)}`);
	if (typeof raw.source !== "string" || raw.source === "") throw new Error(`${where}: source is missing`);
	if (typeof raw.collected_at !== "string") throw new Error(`${where}: collected_at is missing`);
	if (!Array.isArray(raw.rows)) throw new Error(`${where}: rows must be a list`);
	const rows = raw.rows.map((r, i) => rowOf(r, `${where} rows[${i}]`));
	const seen = new Set<string>();
	for (const r of rows) {
		if (seen.has(r.id)) throw new Error(`${where}: row ${r.id} appears twice`);
		seen.add(r.id);
	}
	return { schema: MEASURE_SCHEMA, source: raw.source, collected_at: raw.collected_at, context: contextOf(raw.context), rows };
}

/** Read a command-line option's value (`--name value`), or the fallback. */
export function option(argv: readonly string[], name: string, fallback?: string): string | undefined {
	const i = argv.indexOf(name);
	if (i === -1) return fallback;
	const v = argv[i + 1];
	if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
	return v;
}

/** A tiny assertion helper for the collectors' --self-test modes. Returns 1 on failure. */
export function check(label: string, ok: boolean): number {
	console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
	return ok ? 0 : 1;
}

/** This module's own self-test: the percentile definition and the file's refusals. */
export function selfTestMeasure(): number {
	let failures = 0;
	failures += check("percentile of nothing is null", percentile([], 0.95) === null);
	failures += check("nearest-rank p95 of 1..20 is 19", percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95) === 19);
	failures += check("nearest-rank p75 of [4,1,3,2] is 3", percentile([4, 1, 3, 2], 0.75) === 3);
	failures += check("median of [5] is 5", median([5]) === 5);
	const good = measureFile("t", { origin: "local" }, [measured("api-cli-read", "ms", 12.34567, 3), notMeasured("api-cli-write", "ms", "no probe answered")]);
	const back = parseMeasureFile(JSON.stringify(good));
	failures += check("a written file reads back", back.rows.length === 2 && back.rows[0]?.value === 12.346);
	const refuses = (label: string, mutate: (o: Record<string, unknown>) => void): void => {
		const o: Record<string, unknown> = JSON.parse(JSON.stringify(good));
		mutate(o);
		let threw = false;
		try {
			parseMeasureFile(JSON.stringify(o));
		} catch {
			threw = true;
		}
		failures += check(`refuses ${label}`, threw);
	};
	refuses("another schema", (o) => {
		o.schema = "x/v0";
	});
	refuses("a MEASURED row with no value", (o) => {
		o.rows = [{ id: "a", status: "MEASURED", value: null, unit: "ms", samples: 1, reason: null }];
	});
	refuses("a NOT_MEASURED row with no reason", (o) => {
		o.rows = [{ id: "a", status: "NOT_MEASURED", value: null, unit: "ms", samples: 0, reason: "" }];
	});
	refuses("a NOT_MEASURED row that carries a value", (o) => {
		o.rows = [{ id: "a", status: "NOT_MEASURED", value: 0, unit: "ms", samples: 0, reason: "x" }];
	});
	refuses("a duplicated row", (o) => {
		o.rows = [good.rows[0], good.rows[0]];
	});
	let threw = false;
	try {
		measured("x", "ms", Number.NaN, 1);
	} catch {
		threw = true;
	}
	failures += check("refuses to build a NaN measurement", threw);
	return failures;
}
