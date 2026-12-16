// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// PX-L8 (#9386): /api/cli server time — rows `api-cli-read` (≤ 300 ms p95) and `api-cli-write`
// (≤ 800 ms p95) of apps/console/perf-budgets.yaml (spec §4.7).
//
//   tsx scripts/exercise/perf-api.ts --out <file.json> [--samples 7] [--rounds 3]
//   tsx scripts/exercise/perf-api.ts --self-test
//
// WHERE IT RUNS. Against the ephemeral console the CLI matrix's substrate 2 starts in CI
// (.github/workflows/exercise-cli-nightly.yml, job real-binary): `next start` over a throwaway
// Postgres, on the runner's loopback. It reads the origin and the service token from the
// environment the matrix already sets — ALETHIA_PERF_ORIGIN / ALETHIA_PERF_TOKEN, else
// ALETHIA_MATRIX_ORIGIN / ALETHIA_MATRIX_TOKEN. The token is sent as a bearer header and never
// printed, written or echoed in an error.
//
// WHAT "SERVER TIME" IS HERE. The spec names "request-id logs"; the console writes no per-request
// timing log, and adding one is outside this unit. So the probe times each request from the first
// byte sent to the whole body received, over loopback on the same machine. Loopback adds well under
// a millisecond, so this is server time plus serialisation, an upper bound that can only make a
// ceiling stricter, never laxer.
//
// THE READS are every `GET` route under app/api/cli whose path has no dynamic segment, found by
// reading the route files (so a new read route is measured the night it lands), minus the routes
// that call a third party (DENY below: their time is GitHub's or a cloud's, not ours). A route that
// does not answer 2xx (a required query parameter, a capability this build lacks) is listed in the
// detail with its status and left out of the value. Each route gets one warm-up request (the first
// request to a `next start` route compiles nothing but does load its module), then `--samples` timed
// requests per round.
//
// THE WRITES are a mint-and-revoke pair on the service-token routes — POST /api/cli/tokens, then
// DELETE /api/cli/tokens/<id> — the only write pair under /api/cli that needs nothing seeded and
// leaves nothing behind. The minted token's plaintext arrives in the POST answer; only its `id` is
// read, and the plaintext is dropped with the response.
//
// THE VALUE. The lab rule (perf-budgets.yaml `lab_rule`) is the median of 3 runs: each round's p95 is
// taken over every 2xx sample of that round, and the row's value is the median of the rounds' p95s.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_API_DIR = path.resolve(HERE, "..", "..", "app", "api", "cli");

/**
 * Read routes whose time is a third party's, not the console's: repository listings ask GitHub,
 * GitLab or Bitbucket; the GitHub App status asks GitHub; provider status asks the cloud; billing
 * may ask the payment provider.
 */
const DENY = [/^\/api\/cli\/repositories\//, /^\/api\/cli\/github-app\//, /^\/api\/cli\/providers\//, /^\/api\/cli\/billing$/];

/** A request's outcome: its HTTP status and how long it took. */
interface Timed {
	status: number;
	ms: number;
	body: string;
}

/**
 * Every static `GET` route under app/api/cli, as URL paths, sorted.
 * @param dir the app/api/cli directory to read
 */
export function staticGetRoutes(dir: string = CLI_API_DIR): string[] {
	const out: string[] = [];
	const walk = (d: string, rel: string): void => {
		for (const name of readdirSync(d).sort()) {
			const full = path.join(d, name);
			if (statSync(full).isDirectory()) {
				walk(full, `${rel}/${name}`);
				continue;
			}
			if (name !== "route.ts") continue;
			if (rel.includes("[")) continue;
			if (!exportsGet(readFileSync(full, "utf8"))) continue;
			out.push(`/api/cli${rel}`);
		}
	};
	walk(dir, "");
	return out.sort();
}

/** Does a route module export a GET handler, in either of the two forms the console writes? */
export function exportsGet(source: string): boolean {
	return /^export\s+(?:async\s+function\s+GET\s*\(|const\s+GET\s*=)/m.test(source) || /^export\s*\{[^}]*\bGET\b[^}]*\}/m.test(source);
}

/** The read routes the probe times: the static GET routes minus the third-party ones. */
export function readRoutes(all: readonly string[]): { measured: string[]; denied: string[] } {
	const denied = all.filter((r) => DENY.some((re) => re.test(r)));
	return { measured: all.filter((r) => !denied.includes(r)), denied };
}

/** Time one request, reading the whole body. */
async function timed(origin: string, token: string, method: string, route: string, body?: unknown): Promise<Timed> {
	const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const started = performance.now();
	const res = await fetch(`${origin}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await res.text();
	return { status: res.status, ms: performance.now() - started, body: text };
}

/** Read the `id` of a JSON answer, and nothing else from it. */
export function idOf(body: string): string | null {
	try {
		const parsed: unknown = JSON.parse(body);
		if (typeof parsed === "object" && parsed !== null && "id" in parsed && typeof parsed.id === "string") return parsed.id;
	} catch {
		/* not JSON */
	}
	return null;
}

/** Per-route samples, across rounds. */
interface RouteSamples {
	route: string;
	ok: number[];
	/** The last non-2xx status the route answered, if any. */
	refused: number | null;
}

/** Collect the reads: every route, warm-up then `samples` timed requests, per round. */
async function collectReads(origin: string, token: string, routes: readonly string[], samples: number, rounds: number): Promise<{ perRound: number[][]; perRoute: RouteSamples[] }> {
	const perRoute: RouteSamples[] = routes.map((route) => ({ route, ok: [], refused: null }));
	for (const r of perRoute) await timed(origin, token, "GET", r.route);
	const perRound: number[][] = [];
	for (let round = 0; round < rounds; round++) {
		const these: number[] = [];
		for (const r of perRoute) {
			for (let i = 0; i < samples; i++) {
				const t = await timed(origin, token, "GET", r.route);
				if (t.status >= 200 && t.status < 300) {
					these.push(t.ms);
					r.ok.push(t.ms);
				} else {
					r.refused = t.status;
				}
			}
		}
		perRound.push(these);
	}
	return { perRound, perRoute };
}

/** Collect the writes: `samples` mint-and-revoke pairs per round. */
async function collectWrites(origin: string, token: string, samples: number, rounds: number): Promise<{ perRound: number[][]; refused: string | null; mint: number[]; revoke: number[] }> {
	const perRound: number[][] = [];
	const mint: number[] = [];
	const revoke: number[] = [];
	const stamp = Date.now().toString(36);
	for (let round = 0; round < rounds; round++) {
		const these: number[] = [];
		for (let i = 0; i < samples; i++) {
			const created = await timed(origin, token, "POST", "/api/cli/tokens", { name: `perf-probe-${stamp}-${round}-${i}`, expires_in_days: 1 });
			if (created.status !== 201 && created.status !== 200) return { perRound, refused: `POST /api/cli/tokens answered ${created.status}`, mint, revoke };
			const id = idOf(created.body);
			if (id === null) return { perRound, refused: "POST /api/cli/tokens answered with no id", mint, revoke };
			these.push(created.ms);
			mint.push(created.ms);
			const removed = await timed(origin, token, "DELETE", `/api/cli/tokens/${encodeURIComponent(id)}`);
			if (removed.status < 200 || removed.status >= 300) return { perRound, refused: `DELETE /api/cli/tokens/<id> answered ${removed.status}`, mint, revoke };
			these.push(removed.ms);
			revoke.push(removed.ms);
		}
		perRound.push(these);
	}
	return { perRound, refused: null, mint, revoke };
}

/** The row value: the median, across rounds, of each round's p95. */
export function medianOfRoundP95(perRound: readonly (readonly number[])[]): number | null {
	const p95s: number[] = [];
	for (const r of perRound) {
		const p = percentile(r, 0.95);
		if (p !== null) p95s.push(p);
	}
	return median(p95s);
}

/** Build the two rows from what was collected. */
export function apiRows(
	reads: { perRound: number[][]; perRoute: RouteSamples[] },
	denied: readonly string[],
	writes: { perRound: number[][]; refused: string | null; mint: number[]; revoke: number[] },
): MeasureRow[] {
	const readDetail: MeasureDetail[] = reads.perRoute.map((r) =>
		r.ok.length > 0
			? { key: `GET ${r.route}`, value: percentile(r.ok, 0.95), samples: r.ok.length, ...(r.refused === null ? {} : { note: `also answered ${r.refused}` }) }
			: { key: `GET ${r.route}`, value: null, samples: 0, note: `answered ${r.refused ?? "nothing"}; not counted` },
	);
	for (const d of denied) readDetail.push({ key: `GET ${d}`, value: null, samples: 0, note: "calls a third party; not timed" });
	const readSamples = reads.perRound.reduce((n, r) => n + r.length, 0);
	const readValue = medianOfRoundP95(reads.perRound);
	const read =
		readValue === null
			? notMeasured("api-cli-read", "ms", "no /api/cli read route answered 2xx", 0, readDetail)
			: measured("api-cli-read", "ms", readValue, readSamples, readDetail);

	const writeDetail: MeasureDetail[] = [
		{ key: "POST /api/cli/tokens", value: percentile(writes.mint, 0.95), samples: writes.mint.length },
		{ key: "DELETE /api/cli/tokens/<id>", value: percentile(writes.revoke, 0.95), samples: writes.revoke.length },
	];
	const writeValue = writes.refused === null ? medianOfRoundP95(writes.perRound) : null;
	const write =
		writeValue === null
			? notMeasured("api-cli-write", "ms", writes.refused ?? "no write probe completed", writes.mint.length + writes.revoke.length, writeDetail)
			: measured("api-cli-write", "ms", writeValue, writes.mint.length + writes.revoke.length, writeDetail);
	return [read, write];
}

/** Self-test: the route scan over a planted tree, the value rule, and the rows' refusals. */
function selfTest(): number {
	let failures = selfTestMeasure();
	failures += check("exportsGet: async function", exportsGet("export async function GET(req: Request) {}"));
	failures += check("exportsGet: const", exportsGet("export const GET = withX(handle);"));
	failures += check("exportsGet: re-export list", exportsGet("export { GET, POST } from './x';"));
	failures += check("exportsGet: POST only is not a read", !exportsGet("export const POST = withCliIdempotency(handlePost);"));
	const routes = staticGetRoutes();
	failures += check(`the real tree has static GET routes (${routes.length})`, routes.length >= 20);
	failures += check("whoami is one of them", routes.includes("/api/cli/whoami"));
	failures += check("no dynamic segment is included", routes.every((r) => !r.includes("[")));
	const { measured: kept, denied } = readRoutes(routes);
	failures += check("repository listings are not timed", denied.some((r) => r.startsWith("/api/cli/repositories/")) && kept.every((r) => !r.startsWith("/api/cli/repositories/")));
	failures += check("median of round p95s", medianOfRoundP95([[1, 2, 3, 100], [1, 2, 3, 4], [5, 5, 5, 5]]) === 5);
	failures += check("an empty round is skipped, not read as 0", medianOfRoundP95([[], [10]]) === 10);
	failures += check("idOf reads only the id", idOf(JSON.stringify({ id: "abc", token: "secret" })) === "abc" && idOf("not json") === null);
	const rows = apiRows(
		{ perRound: [[10, 20], [30, 40], [50, 60]], perRoute: [{ route: "/api/cli/whoami", ok: [10, 20, 30, 40, 50, 60], refused: null }, { route: "/api/cli/proposals", ok: [], refused: 400 }] },
		["/api/cli/billing"],
		{ perRound: [], refused: "POST /api/cli/tokens answered 403", mint: [], revoke: [] },
	);
	failures += check("reads: median of [20, 40, 60] is 40", rows[0]?.status === "MEASURED" && rows[0].value === 40);
	failures += check("a refused route is in the detail and not the value", rows[0]?.detail.some((d) => d.key === "GET /api/cli/proposals" && d.value === null) === true);
	failures += check("a refused write is NOT_MEASURED with its reason", rows[1]?.status === "NOT_MEASURED" && rows[1].reason === "POST /api/cli/tokens answered 403");
	return failures;
}

/** Entry point. */
async function main(argv: string[]): Promise<number> {
	if (argv.includes("--self-test")) return selfTest();
	const out = option(argv, "--out");
	if (out === undefined) throw new Error("usage: perf-api.ts --out <file.json> [--samples 7] [--rounds 3] | --self-test");
	const samples = Number(option(argv, "--samples", "7"));
	const rounds = Number(option(argv, "--rounds", "3"));
	const origin = (process.env.ALETHIA_PERF_ORIGIN ?? process.env.ALETHIA_MATRIX_ORIGIN ?? "").replace(/\/+$/, "");
	const token = process.env.ALETHIA_PERF_TOKEN ?? process.env.ALETHIA_MATRIX_TOKEN ?? "";
	const all = staticGetRoutes();
	const { measured: routes, denied } = readRoutes(all);
	if (origin === "" || token === "") {
		const why = "no console to measure: set ALETHIA_PERF_ORIGIN and ALETHIA_PERF_TOKEN (CI: the CLI matrix's ephemeral console)";
		writeMeasureFile(out, measureFile("perf-api", { origin: null, routes: routes.length }, [notMeasured("api-cli-read", "ms", why), notMeasured("api-cli-write", "ms", why)]));
		console.log(`perf-api: ${why}`);
		return 0;
	}
	const reads = await collectReads(origin, token, routes, samples, rounds);
	const writes = await collectWrites(origin, token, samples, rounds);
	const rows = apiRows(reads, denied, writes);
	writeMeasureFile(out, measureFile("perf-api", { origin: new URL(origin).host, routes: routes.length, samples_per_round: samples, rounds }, rows));
	for (const r of rows) console.log(`perf-api: ${r.id} ${r.status === "MEASURED" ? `${r.value} ${r.unit} (p95, median of ${rounds} rounds, ${r.samples} samples)` : `NOT MEASURED — ${r.reason}`}`);
	return 0;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err: unknown) => {
		console.error(`perf-api: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	},
);
