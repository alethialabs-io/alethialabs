// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// PX-L8 (#9386): job latency from `jobs` timestamps — rows queue-claim-warm (≤ 10 s p95),
// queue-claim-cold (≤ 120 s p95), job-plan (≤ 300 s p95), job-deploy-<cloud> and job-destroy-<cloud>
// (floor shape, Hetzner ≤ 900 s, AWS/GCP/Azure ≤ 1800 s, Alibaba ≤ 2100 s) of
// apps/console/perf-budgets.yaml (spec §4.7). The query is scripts/exercise/job-latency.sql; this
// file runs it and turns its one JSON line into measurement rows.
//
//   tsx scripts/exercise/perf-jobs.ts --source prod --out <file.json>
//   tsx scripts/exercise/perf-jobs.ts --source floor --floor-dir <dir> --out <file.json>
//   tsx scripts/exercise/perf-jobs.ts --check-sql            (run the query once, validate its shape)
//   tsx scripts/exercise/perf-jobs.ts --self-test
//
// --source prod   The production control plane, read-only, 28-day window: queue-claim-warm,
//                 queue-claim-cold and job-plan. The connection string is ALETHIA_PERF_JOBS_DATABASE_URL
//                 and NOTHING ELSE — never the app's own ALETHIA_DATABASE_URL, which can write. It should
//                 name a role that can SELECT jobs, runners, runner_usage_sessions and cloud_identities
//                 and nothing more. Unset, every row is NOT_MEASURED and says so: there is no such
//                 secret today (2026-12-16), and a reader that quietly fell back to a writable URL would
//                 be the wrong kind of helpful. The connection also sets default_transaction_read_only,
//                 on top of the SQL's own READ ONLY transaction.
//
// --source floor  The real-cloud nightly floor runs (.github/workflows/e2e-nightly.yml). Each leg runs
//                 job-latency.sql against its own throwaway control-plane database after the run and
//                 uploads the result in an envelope (schema alethia.job-latency-run/v1: provider,
//                 dimension, run_id, latency). --floor-dir is where the report job downloaded those
//                 artifacts. Only `floor` envelopes count. Per cloud, the row's value is the median,
//                 over the newest three runs that carry a DEPLOY (or DESTROY), of that run's max — the
//                 lab rule's median of 3 runs, over the row's `max` stat.
//
// --check-sql     Runs the query against ALETHIA_DATABASE_URL (the CLI matrix's throwaway database) and
//                 refuses an answer of the wrong shape. Its numbers are not recorded: no runner claims
//                 a job there. It is how a free CI job keeps the SQL honest between paid floor runs.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadBudgets } from "../../../../scripts/exercise/lib/perf-budgets.mjs";
import {
	check,
	type MeasureDetail,
	type MeasureRow,
	measured,
	measureFile,
	median,
	notMeasured,
	option,
	selfTestMeasure,
	writeMeasureFile,
} from "./perf-measure";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SQL_PATH = path.resolve(HERE, "..", "..", "..", "..", "scripts", "exercise", "job-latency.sql");

/**
 * The clouds the budget file has DEPLOY floor rows for, read from its row ids (`job-deploy-<cloud>`),
 * so a cloud added to the budgets is collected without a list here to keep in step.
 */
export function floorClouds(doc: Record<string, unknown> = loadBudgets()): string[] {
	const out: string[] = [];
	if (!Array.isArray(doc.budgets)) return out;
	for (const r of doc.budgets) {
		if (typeof r !== "object" || r === null || !("id" in r) || typeof r.id !== "string") continue;
		const m = /^job-deploy-(.+)$/.exec(r.id);
		if (m?.[1] !== undefined) out.push(m[1]);
	}
	return out;
}

/** The production read's connection variable. Deliberately not the app's own database URL. */
export const PROD_URL_ENV = "ALETHIA_PERF_JOBS_DATABASE_URL";

/** n and nearest-rank percentiles of one metric, in seconds. */
export interface Dist {
	n: number;
	p50: number | null;
	p95: number | null;
}

/** One cloud's DEPLOY or DESTROY durations, in seconds. */
export interface CloudDist extends Dist {
	provider: string;
	max: number | null;
}

/** What job-latency.sql prints. */
export interface Latency {
	window_days: number;
	measured_at: string;
	claim_warm: Dist;
	claim_cold: Dist;
	plan: Dist;
	deploy: CloudDist[];
	destroy: CloudDist[];
}

/** Narrow an unknown to a plain object. */
function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A number or null, refusing anything else. */
function numOrNull(v: unknown, where: string): number | null {
	if (v === null || v === undefined) return null;
	if (typeof v === "number" && Number.isFinite(v)) return v;
	throw new Error(`${where}: expected a number or null, got ${JSON.stringify(v)}`);
}

/** Read one distribution. */
function distOf(v: unknown, where: string): Dist {
	if (!isObject(v)) throw new Error(`${where}: missing`);
	const n = numOrNull(v.n, `${where}.n`) ?? 0;
	return { n, p50: numOrNull(v.p50, `${where}.p50`), p95: numOrNull(v.p95, `${where}.p95`) };
}

/** Read the per-cloud list. */
function cloudsOf(v: unknown, where: string): CloudDist[] {
	if (!Array.isArray(v)) throw new Error(`${where}: must be a list`);
	return v.map((c, i) => {
		if (!isObject(c) || typeof c.provider !== "string") throw new Error(`${where}[${i}]: needs a provider`);
		return { provider: c.provider, ...distOf(c, `${where}[${i}]`), max: numOrNull(c.max, `${where}[${i}].max`) };
	});
}

/** Parse and validate job-latency.sql's output. */
export function parseLatency(text: string): Latency {
	const raw: unknown = JSON.parse(text.trim());
	if (!isObject(raw) || raw.schema !== "alethia.job-latency/v1") throw new Error("not alethia.job-latency/v1 output");
	const window = numOrNull(raw.window_days, "window_days");
	if (window === null || typeof raw.measured_at !== "string") throw new Error("window_days and measured_at are required");
	return {
		window_days: window,
		measured_at: raw.measured_at,
		claim_warm: distOf(raw.claim_warm, "claim_warm"),
		claim_cold: distOf(raw.claim_cold, "claim_cold"),
		plan: distOf(raw.plan, "plan"),
		deploy: cloudsOf(raw.deploy, "deploy"),
		destroy: cloudsOf(raw.destroy, "destroy"),
	};
}

/** Run job-latency.sql against `url`, read-only, and parse its answer. The URL is never printed. */
export function runSql(url: string, windowDays = 28): Latency {
	const res = spawnSync("psql", ["-d", url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", `window_days=${windowDays}`, "-f", SQL_PATH], {
		encoding: "utf8",
		env: { ...process.env, PGOPTIONS: "-c default_transaction_read_only=on", PGCONNECT_TIMEOUT: "15" },
		timeout: 120_000,
	});
	if (res.error) throw new Error(`psql did not run: ${res.error.message}`);
	if (res.status !== 0) {
		const first = (res.stderr || "").split("\n").find((l) => l.trim() !== "") ?? "";
		throw new Error(`job-latency.sql failed (exit ${String(res.status)}): ${first.replace(/postgres(ql)?:\/\/\S+/g, "<url>")}`);
	}
	return parseLatency(res.stdout);
}

/** The production rows: claim latency (warm, cold) and PLAN duration, p95 in seconds. */
export function prodRows(l: Latency): MeasureRow[] {
	const row = (id: string, d: Dist, what: string): MeasureRow =>
		d.p95 === null
			? notMeasured(id, "s", `no ${what} in the last ${l.window_days} days`, d.n)
			: measured(id, "s", d.p95, d.n, [{ key: "p50", value: d.p50, samples: d.n }]);
	return [row("queue-claim-warm", l.claim_warm, "job claimed by a warm runner"), row("queue-claim-cold", l.claim_cold, "job claimed by a cold managed runner"), row("job-plan", l.plan, "successful PLAN")];
}

/** The production rows when there is no read-only production connection. */
export function prodNotConfigured(): MeasureRow[] {
	const why = `not configured: no read-only production database connection (${PROD_URL_ENV} is unset)`;
	return [notMeasured("queue-claim-warm", "s", why), notMeasured("queue-claim-cold", "s", why), notMeasured("job-plan", "s", why)];
}

/** One floor run's result, as the e2e nightly uploads it. */
export interface FloorRun {
	provider: string;
	dimension: string;
	runId: number;
	latency: Latency;
}

/** Parse an alethia.job-latency-run/v1 envelope. */
export function parseFloorRun(text: string, where: string): FloorRun {
	const raw: unknown = JSON.parse(text);
	if (!isObject(raw) || raw.schema !== "alethia.job-latency-run/v1") throw new Error(`${where}: not alethia.job-latency-run/v1`);
	if (typeof raw.provider !== "string" || typeof raw.dimension !== "string") throw new Error(`${where}: provider and dimension are required`);
	const runId = Number(raw.run_id);
	if (!Number.isFinite(runId)) throw new Error(`${where}: run_id must be a number`);
	return { provider: raw.provider, dimension: raw.dimension, runId, latency: parseLatency(JSON.stringify(raw.latency)) };
}

/** Every envelope under `dir`, recursively. Files that are not envelopes are refused, not skipped. */
export function readFloorDir(dir: string): FloorRun[] {
	const out: FloorRun[] = [];
	const walk = (d: string): void => {
		for (const name of readdirSync(d).sort()) {
			const full = path.join(d, name);
			if (statSync(full).isDirectory()) walk(full);
			else if (name.endsWith(".json")) out.push(parseFloorRun(readFileSync(full, "utf8"), full));
		}
	};
	walk(dir);
	return out;
}

/** The floor rows: per cloud and kind, the median over the newest three floor runs of each run's max. */
export function floorRows(runs: readonly FloorRun[], clouds: readonly string[] = floorClouds()): MeasureRow[] {
	const floor = runs.filter((r) => r.dimension === "floor").sort((a, b) => b.runId - a.runId);
	const rows: MeasureRow[] = [];
	const kinds: readonly ("deploy" | "destroy")[] = ["deploy", "destroy"];
	for (const kind of kinds) {
		for (const cloud of clouds) {
			const id = `job-${kind}-${cloud}`;
			const seen: { runId: number; max: number; n: number }[] = [];
			for (const r of floor) {
				if (r.provider !== cloud) continue;
				const d = r.latency[kind].find((c) => c.provider === cloud);
				if (d === undefined || d.max === null || d.n === 0) continue;
				seen.push({ runId: r.runId, max: d.max, n: d.n });
				if (seen.length === 3) break;
			}
			const detail: MeasureDetail[] = seen.map((s) => ({ key: `run ${s.runId}`, value: s.max, samples: s.n }));
			const value = median(seen.map((s) => s.max));
			const nights = floor.filter((r) => r.provider === cloud).length;
			rows.push(
				value === null
					? notMeasured(id, "s", nights === 0 ? `no ${cloud} floor run uploaded its job latency yet` : `${nights} ${cloud} floor run(s), none with a successful ${kind.toUpperCase()}`, 0, detail)
					: measured(id, "s", value, seen.length, detail),
			);
		}
	}
	return rows;
}

/** Self-test over planted query answers and envelopes. */
function selfTest(): number {
	let failures = selfTestMeasure();
	const answer = (deployMax: number | null) =>
		JSON.stringify({
			schema: "alethia.job-latency/v1",
			window_days: 28,
			measured_at: "2026-12-16T00:00:00Z",
			claim_warm: { n: 40, p50: 2, p95: 7.5 },
			claim_cold: { n: 0, p50: null, p95: null },
			plan: { n: 12, p50: 50, p95: 180 },
			deploy: deployMax === null ? [] : [{ provider: "hetzner", n: 1, p50: deployMax, p95: deployMax, max: deployMax }],
			destroy: [],
		});
	const l = parseLatency(answer(600));
	const prod = prodRows(l);
	failures += check("warm claim p95 is recorded in seconds", prod[0]?.status === "MEASURED" && prod[0].value === 7.5 && prod[0].unit === "s");
	failures += check("no cold claim is NOT_MEASURED, not 0", prod[1]?.status === "NOT_MEASURED" && prod[1].value === null);
	failures += check("not configured names the variable", prodNotConfigured().every((r) => r.status === "NOT_MEASURED" && r.reason?.includes(PROD_URL_ENV) === true));
	const env = (runId: number, provider: string, dimension: string, max: number | null) =>
		parseFloorRun(JSON.stringify({ schema: "alethia.job-latency-run/v1", provider, dimension, run_id: runId, latency: JSON.parse(answer(max)) }), "planted");
	const rows = floorRows([env(1, "hetzner", "floor", 900), env(2, "hetzner", "floor", 500), env(3, "hetzner", "floor", 700), env(4, "hetzner", "floor", 600), env(5, "hetzner", "maxconfig", 5000), env(6, "hetzner", "floor", null)]);
	const deployHetzner = rows.find((r) => r.id === "job-deploy-hetzner");
	failures += check("floor: median of the newest three floor runs' max (600, 700, 500 → 600)", deployHetzner?.value === 600 && deployHetzner.samples === 3);
	failures += check("a maxconfig run never counts toward a floor row", !deployHetzner?.detail.some((d) => d.key === "run 5"));
	const aws = rows.find((r) => r.id === "job-deploy-aws");
	failures += check("a cloud with no run is NOT_MEASURED with a reason", aws?.status === "NOT_MEASURED" && aws.reason?.includes("no aws floor run") === true);
	failures += check("the floor clouds are read from the budgets file (at least five)", floorClouds().length >= 5 && floorClouds().includes("hetzner"));
	failures += check("every floor row is present", rows.length === floorClouds().length * 2);
	let threw = false;
	try {
		parseLatency(JSON.stringify({ schema: "alethia.job-latency/v1", window_days: 28, measured_at: "x", claim_warm: { n: 1, p50: "1", p95: 1 }, claim_cold: {}, plan: {}, deploy: [], destroy: [] }));
	} catch {
		threw = true;
	}
	failures += check("refuses a non-numeric percentile", threw);
	const sql = readFileSync(SQL_PATH, "utf8");
	failures += check("the SQL opens a READ ONLY transaction and rolls it back", /BEGIN TRANSACTION READ ONLY;/.test(sql) && /\nROLLBACK;\s*$/.test(sql));
	failures += check("the SQL contains no write statement", !/^\s*(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|COPY)\b/im.test(sql));
	return failures;
}

/** Entry point. */
function main(argv: string[]): number {
	if (argv.includes("--self-test")) return selfTest();
	if (argv.includes("--check-sql")) {
		const url = process.env.ALETHIA_DATABASE_URL ?? "";
		if (url === "") throw new Error("--check-sql needs ALETHIA_DATABASE_URL (a throwaway database)");
		const l = runSql(url);
		console.log(`perf-jobs: job-latency.sql answered in shape (claims ${l.claim_warm.n} warm / ${l.claim_cold.n} cold, ${l.plan.n} plans, ${l.deploy.length + l.destroy.length} cloud lines)`);
		return 0;
	}
	const out = option(argv, "--out");
	const source = option(argv, "--source");
	if (out === undefined || (source !== "prod" && source !== "floor")) throw new Error("usage: perf-jobs.ts --source prod|floor --out <file.json> [--floor-dir <dir>] | --check-sql | --self-test");
	let rows: MeasureRow[];
	const context: Record<string, string | number | boolean | null> = { source };
	if (source === "prod") {
		const url = process.env[PROD_URL_ENV] ?? "";
		if (url === "") {
			rows = prodNotConfigured();
		} else {
			const l = runSql(url, 28);
			context.window_days = l.window_days;
			rows = prodRows(l);
		}
	} else {
		const dir = option(argv, "--floor-dir");
		const runs = dir === undefined ? [] : readFloorDir(dir);
		context.floor_runs = runs.filter((r) => r.dimension === "floor").length;
		rows = floorRows(runs);
	}
	writeMeasureFile(out, measureFile("perf-jobs", context, rows));
	for (const r of rows) console.log(`perf-jobs: ${r.id} ${r.status === "MEASURED" ? `${r.value} ${r.unit} (${r.samples} samples)` : `NOT MEASURED — ${r.reason}`}`);
	return 0;
}

try {
	process.exit(main(process.argv.slice(2)));
} catch (err: unknown) {
	console.error(`perf-jobs: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
