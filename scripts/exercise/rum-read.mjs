#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// PX-L8 (#9386): the production RUM reader — rows field-lcp (≤ 2.5 s), field-inp (≤ 200 ms),
// field-cls (≤ 0.1) and field-ttfb (≤ 800 ms) of apps/console/perf-budgets.yaml, each a p75 per
// route over a 28-day window (spec §4.7).
//
//   node scripts/exercise/rum-read.mjs --out <file.json> [--days 28] [--min-views 50]
//   node scripts/exercise/rum-read.mjs --self-test
//
// THE SOURCE. The console's browsers report Core Web Vitals into PostHog in one of two shapes, and
// this reads both (apps/console/components/providers/analytics-provider.tsx decides which):
//   - with PostHog on (production), PostHog's own capture (`capture_performance: { web_vitals }`):
//     `$web_vitals` events carrying `$web_vitals_<LCP|INP|CLS|FCP>_value` and the page's `$pathname`.
//     posthog-js measures LCP, CLS, FCP and INP only, never TTFB;
//   - the console's own `web_vitals` events with `metric`, `value` (ms; CLS a unitless score) and
//     `route` (the pathname). In production these carry TTFB alone: apps/console/lib/analytics/ttfb.ts
//     sends one per document navigation, from PerformanceNavigationTiming.responseStart, after
//     consent (#9528). On the Umami path components/analytics/web-vitals.tsx sends every metric in
//     this shape, so a self-host that also points it at PostHog is read the same way.
// So in production field-lcp/inp/cls come from the first shape and field-ttfb from the second. With
// no TTFB sample in the window, field-ttfb reads NOT MEASURED rather than borrowing another metric.
//
// READ-ONLY. The only call is POST /api/projects/<id>/query/ with a SELECT. It writes nothing to
// PostHog, files nothing and stores nothing but the measurement file.
//
// CREDENTIALS. POSTHOG_PERSONAL_API_KEY and POSTHOG_PROJECT_ID, the repository secrets the PostHog
// error filer (.github/workflows/posthog-error-issues.yml) already reads, with the query:read scope it
// already needs; POSTHOG_HOST (a repository variable, default https://eu.posthog.com). The key is
// sent as a bearer header only. It is never printed, never written, and an error body is cut before
// it is echoed. With no key or no project, every row is NOT_MEASURED "not configured" and the exit
// code is 0: a reader with no credential is a report, not a red run. A key PostHog refuses is the
// same, with the HTTP status, plus a ::warning:: line so the rotation is visible.
//
// FROM PATHNAMES TO ROUTES. `route` is the pathname a person saw (/acme/shop/clusters), not the route
// it belongs to. Each one is matched to the console's route list (perf-budgets.yaml
// `route_classes`, the 62 routes PX-L1 classified): a `[x]` segment matches one segment, `[...x]`
// one or more, `[[...x]]` zero or more, and among several matches the one with the most literal
// segments wins (`/[org]/~/jobs` over `/[org]/[project]/jobs`). A pathname no route matches is
// counted, not guessed. ALETHIA_RUM_HOST, when set, keeps only events from that host (the
// marketing site may report into the same project); the hosts seen are listed either way.
//
// THE VALUE. Per route and metric, the nearest-rank p75 of the window's samples. A route with fewer
// than --min-views samples (the field rule: 50) is NOT MEASURED for that metric. The row's value is
// the WORST measured route's p75, because the ceiling is "every route": the committed ceiling then
// binds the slowest route, and every route appears in the detail with its own p75 and count.
//
// Do NOT pipe it: a pipe reports the exit code of its last command.

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBudgets } from "./lib/perf-budgets.mjs";

/** The four field rows, with the event's metric name and the budget row's unit. */
export const FIELD_ROWS = [
	{ id: "field-lcp", metric: "LCP", unit: "ms" },
	{ id: "field-inp", metric: "INP", unit: "ms" },
	{ id: "field-cls", metric: "CLS", unit: "score" },
	{ id: "field-ttfb", metric: "TTFB", unit: "ms" },
];

const ROW_LIMIT = 50000;

/**
 * The nearest-rank percentile (perf-measure.ts uses the same definition).
 * @param {number[]} values
 * @param {number} q
 * @returns {number|null}
 */
export function percentile(values, q) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? null;
}

/**
 * Split a path into its segments.
 * @param {string} p
 * @returns {string[]}
 */
function segments(p) {
	return p.split("/").filter((s) => s !== "");
}

/**
 * Does `pathname` belong to the route `pattern`? Returns the number of literal segments matched,
 * or -1 when it does not match.
 * @param {string} pattern  e.g. /[org]/~/jobs/[id]
 * @param {string} pathname e.g. /acme/~/jobs/7f3…
 * @returns {number}
 */
export function matchRoute(pattern, pathname) {
	const pat = segments(pattern);
	const got = segments(pathname);
	let literals = 0;
	for (let i = 0; i < pat.length; i++) {
		const p = pat[i];
		if (p.startsWith("[[...")) return i === pat.length - 1 ? literals : -1;
		if (p.startsWith("[...")) return i === pat.length - 1 && got.length > i ? literals : -1;
		if (i >= got.length) return -1;
		if (p.startsWith("[")) continue;
		if (p !== got[i]) return -1;
		literals++;
	}
	return got.length === pat.length ? literals : -1;
}

/**
 * The most specific route a pathname belongs to, or null.
 * @param {string[]} routes
 * @param {string} pathname
 * @returns {string|null}
 */
export function routeOf(routes, pathname) {
	let best = null;
	let bestScore = -1;
	for (const r of routes) {
		const score = matchRoute(r, pathname);
		if (score > bestScore) {
			best = r;
			bestScore = score;
		}
	}
	return best;
}

/**
 * @typedef {{ route: string, metric: string, value: number, host: string }} Sample
 * @typedef {{ key: string, value: number|null, samples: number, note?: string }} Detail
 * @typedef {{ id: string, status: "MEASURED"|"NOT_MEASURED", value: number|null, unit: string, samples: number, reason: string|null, detail: Detail[] }} Row
 */

/**
 * A NOT_MEASURED row.
 * @param {{ id: string, unit: string }} r
 * @param {string} reason
 * @param {Detail[]} [detail]
 * @returns {Row}
 */
function notMeasured(r, reason, detail = []) {
	return { id: r.id, status: "NOT_MEASURED", value: null, unit: r.unit, samples: 0, reason, detail };
}

/**
 * Turn the window's samples into the four field rows.
 * @param {Sample[]} samples
 * @param {string[]} routes the console's route list
 * @param {number} minViews
 * @returns {{ rows: Row[], unmatched: number }}
 */
export function fieldRows(samples, routes, minViews) {
	/** @type {Map<string, Map<string, number[]>>} metric → route → values */
	const by = new Map();
	let unmatched = 0;
	for (const s of samples) {
		const route = routeOf(routes, s.route);
		if (route === null) {
			unmatched++;
			continue;
		}
		const m = by.get(s.metric) ?? new Map();
		const list = m.get(route) ?? [];
		list.push(s.value);
		m.set(route, list);
		by.set(s.metric, m);
	}
	const rows = FIELD_ROWS.map((r) => {
		const perRoute = by.get(r.metric) ?? new Map();
		/** @type {Detail[]} */
		const detail = [];
		let worst = null;
		let total = 0;
		for (const route of [...perRoute.keys()].sort()) {
			const values = perRoute.get(route) ?? [];
			total += values.length;
			if (values.length < minViews) {
				detail.push({ key: route, value: null, samples: values.length, note: `NOT MEASURED: fewer than ${minViews} samples` });
				continue;
			}
			const p75 = percentile(values, 0.75);
			detail.push({ key: route, value: p75, samples: values.length });
			if (p75 !== null && (worst === null || p75 > worst)) worst = p75;
		}
		if (worst === null) {
			return { ...notMeasured(r, total === 0 ? `no ${r.metric} samples in the window` : `no route reached ${minViews} ${r.metric} samples in the window (${total} samples over ${perRoute.size} routes)`, detail), samples: total };
		}
		/** @type {Row} */
		const row = { id: r.id, status: "MEASURED", value: Math.round(worst * 1000) / 1000, unit: r.unit, samples: total, reason: null, detail };
		return row;
	});
	return { rows, unmatched };
}

/**
 * A host filter clause, keeping only characters a host can contain.
 * @param {string} host  "" for every host
 * @returns {string}
 */
function hostClause(host) {
	return host === "" ? "" : ` AND properties.$host = '${host.replace(/[^a-zA-Z0-9.:-]/g, "")}'`;
}

/**
 * The HogQL query over PostHog's own `$web_vitals` events: one row per event, a column per metric.
 * @param {number} days
 * @param {string} host  "" for every host
 * @returns {string}
 */
export function hogqlNative(days, host) {
	return (
		"SELECT coalesce(properties.$pathname, path(properties.$current_url)), properties.$host, " +
		"toFloat(properties.$web_vitals_LCP_value), toFloat(properties.$web_vitals_INP_value), toFloat(properties.$web_vitals_CLS_value) " +
		`FROM events WHERE event = '$web_vitals' AND timestamp > now() - INTERVAL ${Math.trunc(days)} DAY${hostClause(host)} ` +
		`ORDER BY timestamp DESC LIMIT ${ROW_LIMIT}`
	);
}

/**
 * The HogQL query over the console's own `web_vitals` events: one row per sample.
 * @param {number} days
 * @param {string} host  "" for every host
 * @returns {string}
 */
export function hogql(days, host) {
	return (
		"SELECT properties.route, properties.metric, toFloat(properties.value), properties.$host FROM events " +
		`WHERE event = 'web_vitals' AND timestamp > now() - INTERVAL ${Math.trunc(days)} DAY ` +
		`AND properties.metric IN ('LCP', 'INP', 'CLS', 'TTFB')${hostClause(host)} ` +
		`ORDER BY timestamp DESC LIMIT ${ROW_LIMIT}`
	);
}

/**
 * The result rows of a query answer.
 * @param {unknown} body
 * @returns {unknown[]}
 */
function resultsOf(body) {
	if (typeof body !== "object" || body === null || !("results" in body) || !Array.isArray(body.results)) throw new Error("PostHog answered without a results list");
	return body.results;
}

/**
 * Is `v` a usable measurement?
 * @param {unknown} v
 * @returns {v is number}
 */
function isValue(v) {
	return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Read the console reporter's rows into samples, dropping malformed ones.
 * @param {unknown} body
 * @returns {Sample[]}
 */
export function samplesOf(body) {
	/** @type {Sample[]} */
	const out = [];
	for (const r of resultsOf(body)) {
		if (!Array.isArray(r)) continue;
		const [route, metric, value, host] = r;
		if (typeof route !== "string" || typeof metric !== "string" || !isValue(value)) continue;
		out.push({ route, metric, value, host: typeof host === "string" ? host : "" });
	}
	return out;
}

/**
 * Read PostHog's `$web_vitals` rows into samples: each event gives up to three (LCP, INP, CLS).
 * @param {unknown} body
 * @returns {Sample[]}
 */
export function nativeSamplesOf(body) {
	/** @type {Sample[]} */
	const out = [];
	for (const r of resultsOf(body)) {
		if (!Array.isArray(r)) continue;
		const [route, host, lcp, inp, cls] = r;
		if (typeof route !== "string") continue;
		const h = typeof host === "string" ? host : "";
		if (isValue(lcp)) out.push({ route, metric: "LCP", value: lcp, host: h });
		if (isValue(inp)) out.push({ route, metric: "INP", value: inp, host: h });
		if (isValue(cls)) out.push({ route, metric: "CLS", value: cls, host: h });
	}
	return out;
}

/**
 * Write the measurement file (schema alethia.perf-measure/v1, perf-measure.ts).
 * @param {string} out
 * @param {Record<string, string|number|boolean|null>} context
 * @param {Row[]} rows
 */
function write(out, context, rows) {
	writeFileSync(out, `${JSON.stringify({ schema: "alethia.perf-measure/v1", source: "rum-read", collected_at: new Date().toISOString(), context, rows }, null, 2)}\n`);
	for (const r of rows) console.log(`rum-read: ${r.id} ${r.status === "MEASURED" ? `${r.value} ${r.unit} (worst route p75, ${r.samples} samples)` : `NOT MEASURED — ${r.reason}`}`);
}

/**
 * Read an option's value.
 * @param {string[]} argv
 * @param {string} name
 * @param {string} [fallback]
 * @returns {string|undefined}
 */
function option(argv, name, fallback) {
	const i = argv.indexOf(name);
	return i === -1 ? fallback : argv[i + 1];
}

/** @returns {number} failures */
function selfTest() {
	let failures = 0;
	/** @param {string} label @param {boolean} ok */
	const check = (label, ok) => {
		console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
		if (!ok) failures++;
	};
	const routes = ["/", "/[org]", "/[org]/[project]", "/[org]/[project]/jobs", "/[org]/~/jobs", "/[org]/~/jobs/[id]", "/dashboard/[[...rest]]", "/login"];
	check("literal beats dynamic: /login", routeOf(routes, "/login") === "/login");
	check("/acme is an org", routeOf(routes, "/acme") === "/[org]");
	check("~ beats [project]", routeOf(routes, "/acme/~/jobs") === "/[org]/~/jobs");
	check("a project's jobs", routeOf(routes, "/acme/shop/jobs") === "/[org]/[project]/jobs");
	check("a job id", routeOf(routes, "/acme/~/jobs/123") === "/[org]/~/jobs/[id]");
	check("optional catch-all, empty", routeOf(routes, "/dashboard") === "/dashboard/[[...rest]]");
	check("optional catch-all, deep", routeOf(routes, "/dashboard/a/b") === "/dashboard/[[...rest]]");
	check("root", routeOf(routes, "/") === "/");
	check("too deep matches nothing", routeOf(routes, "/a/b/c/d/e/f") === null);
	check("p75 nearest rank", percentile([1, 2, 3, 4], 0.75) === 3);
	/** @type {Sample[]} */
	const samples = [];
	for (let i = 1; i <= 60; i++) samples.push({ route: "/acme/shop/jobs", metric: "LCP", value: i * 10, host: "h" });
	for (let i = 1; i <= 50; i++) samples.push({ route: `/org${i}`, metric: "LCP", value: 5000, host: "h" });
	for (let i = 1; i <= 10; i++) samples.push({ route: "/login", metric: "LCP", value: 99999, host: "h" });
	samples.push({ route: "/x/y/z/w/v/u", metric: "LCP", value: 1, host: "h" });
	const { rows, unmatched } = fieldRows(samples, routes, 50);
	const lcp = rows.find((r) => r.id === "field-lcp");
	check("worst measured route wins (/[org] at 5000)", lcp?.status === "MEASURED" && lcp.value === 5000);
	check("a route under 50 samples is NOT MEASURED in the detail, not the value", lcp?.detail.some((d) => d.key === "/login" && d.value === null) === true);
	check("a pathname no route matches is counted", unmatched === 1);
	check("no INP samples is NOT_MEASURED", rows.find((r) => r.id === "field-inp")?.status === "NOT_MEASURED");
	check("the host filter strips anything but a host", hogql(28, "app.example.io'; DROP").includes("properties.$host = 'app.example.ioDROP'"));
	const native = nativeSamplesOf({ results: [["/acme", "h", 1200, null, 0.02], ["/acme", "h", null, 80, null], [null, "h", 1, 1, 1]] });
	check("a native event gives one sample per metric it carries", native.length === 3 && native.filter((x) => x.metric === "LCP").length === 1 && native.some((x) => x.metric === "INP" && x.value === 80));
	check("the native query reads $web_vitals and its value properties", hogqlNative(28, "").includes("event = '$web_vitals'") && hogqlNative(28, "").includes("$web_vitals_INP_value"));
	// #9528: production's TTFB arrives as the console's own `web_vitals` event beside PostHog's
	// `$web_vitals` (which has none); the two shapes merge into one sample list and field-ttfb is read.
	const ttfbRows = [];
	for (let i = 1; i <= 60; i++) ttfbRows.push([`/acme/shop/jobs`, "TTFB", i * 10, "h"]);
	const reporterTtfb = samplesOf({ results: ttfbRows });
	const merged = fieldRows([...nativeSamplesOf({ results: [["/acme/shop/jobs", "h", 1200, 80, 0.02]] }), ...reporterTtfb], routes, 50);
	const ttfb = merged.rows.find((r) => r.id === "field-ttfb");
	check("the reporter's TTFB events fill field-ttfb (p75 of 10..600 = 450 ms)", ttfb?.status === "MEASURED" && ttfb.value === 450 && ttfb.samples === 60);
	check("TTFB is keyed by route, not pathname", ttfb?.detail.length === 1 && ttfb.detail[0]?.key === "/[org]/[project]/jobs");
	check("the native rows still give no TTFB of their own", nativeSamplesOf({ results: [["/a", "h", 1, 1, 1]] }).every((x) => x.metric !== "TTFB"));
	check("the reporter query asks for TTFB", hogql(28, "").includes("'TTFB'") && hogql(28, "").includes("event = 'web_vitals'"));
	check("malformed rows are dropped", samplesOf({ results: [["/a", "LCP", 1, "h"], ["/a", "LCP", "x", "h"], ["/a", "LCP", -1, "h"]] }).length === 1);
	return failures;
}

/**
 * Run the read and write the file.
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
async function main(argv) {
	if (argv.includes("--self-test")) return selfTest();
	const out = option(argv, "--out");
	if (out === undefined) throw new Error("usage: rum-read.mjs --out <file.json> [--days 28] [--min-views 50] | --self-test");
	const days = Number(option(argv, "--days", "28"));
	const minViews = Number(option(argv, "--min-views", "50"));
	const key = process.env.POSTHOG_PERSONAL_API_KEY ?? "";
	const project = process.env.POSTHOG_PROJECT_ID ?? "";
	const host = (process.env.POSTHOG_HOST || "https://eu.posthog.com").replace(/\/+$/, "");
	const rumHost = process.env.ALETHIA_RUM_HOST ?? "";
	/** @type {Record<string, string|number|boolean|null>} */
	const context = { provider: "posthog", window_days: days, min_views: minViews, host_filter: rumHost === "" ? null : rumHost };
	if (key === "" || project === "") {
		const missing = [key === "" ? "POSTHOG_PERSONAL_API_KEY" : "", project === "" ? "POSTHOG_PROJECT_ID" : ""].filter((s) => s !== "").join(" and ");
		write(out, context, FIELD_ROWS.map((r) => notMeasured(r, `not configured: ${missing} unset`)));
		return 0;
	}
	/**
	 * Run one HogQL query; a refusal is returned as the reason, never thrown.
	 * @param {string} query
	 * @returns {Promise<{ body: unknown, why: null } | { body: null, why: string }>}
	 */
	const run = async (query) => {
		const res = await fetch(`${host}/api/projects/${encodeURIComponent(project)}/query/`, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
		});
		if (res.ok) return { body: await res.json(), why: null };
		await res.body?.cancel();
		return { body: null, why: res.status === 401 || res.status === 403 ? `PostHog refused the key (HTTP ${res.status}): rotate POSTHOG_PERSONAL_API_KEY with the query:read scope` : `PostHog query failed (HTTP ${res.status})` };
	};
	const native = await run(hogqlNative(days, rumHost));
	const custom = native.why === null ? await run(hogql(days, rumHost)) : native;
	if (native.why !== null || custom.why !== null) {
		const why = native.why ?? custom.why ?? "PostHog query failed";
		console.log(`::warning::rum-read: ${why}`);
		write(out, context, FIELD_ROWS.map((r) => notMeasured(r, why)));
		return 0;
	}
	const nativeSamples = nativeSamplesOf(native.body);
	const customSamples = samplesOf(custom.body);
	const samples = [...nativeSamples, ...customSamples];
	context.native_samples = nativeSamples.length;
	context.reporter_samples = customSamples.length;
	const routes = /** @type {Array<Record<string, unknown>>} */ (loadBudgets().route_classes ?? []).map((r) => String(r.route));
	const { rows: measuredRows, unmatched } = fieldRows(samples, routes, minViews);
	const rows = measuredRows.map((r) =>
		r.id === "field-ttfb" && r.status === "NOT_MEASURED" && !samples.some((s) => s.metric === "TTFB")
			? { ...r, reason: "no TTFB samples: no `web_vitals` event with metric TTFB in the window (the console sends one per document navigation from apps/console/lib/analytics/ttfb.ts)" }
			: r,
	);
	const hosts = new Map();
	for (const s of samples) hosts.set(s.host, (hosts.get(s.host) ?? 0) + 1);
	context.samples = samples.length;
	context.truncated = nativeSamples.length >= ROW_LIMIT || customSamples.length >= ROW_LIMIT;
	context.unmatched_pathnames = unmatched;
	context.hosts = [...hosts.entries()].sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h || "(none)"}:${n}`).join(", ");
	write(out, context, rows);
	return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(err) => {
			console.error(`rum-read: ${err instanceof Error ? err.message : String(err)}`);
			process.exit(1);
		},
	);
}
