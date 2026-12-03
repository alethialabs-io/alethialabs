#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Load sanity check of sign-in and the dashboard (REL-L9, #6910). Runs ON the sandbox box, next to
// the console it measures, and steps concurrency up until throughput stops scaling — the knee —
// recording requests per second, latency and the console's resident memory at every step.
//
//   node scripts/ops/load-sanity/load-sanity.mjs \
//     --base http://localhost:3100 --origin https://env1-dev.alethialabs.io \
//     --log /var/log/alethia-<slug>.log --email <demo owner> \
//     [--port 3100] [--steps 1,2,4,8,16,32,64] [--step-seconds 20] [--label dev] \
//     [--signin-base http://localhost:3100] [--accept-terms] [--cf-ip] [--out result.json]
//
// It is zero-dependency (Node >= 20) except for --accept-terms, which borrows the console's own
// Playwright to tick the clickwrap once (the gate is a server action, not an API a script can call).
//
// What it does, in order:
//   1  signs the demo owner in through the REAL email-OTP flow: request a code, read it from the
//      console log (a sandbox env logs codes instead of sending them), verify it, keep the cookie;
//   2  resolves the dashboard the way a browser does: `/` redirects a signed-in user to their org;
//   3  times a few complete OTP sign-ins, sequentially (the send endpoint is rate limited, so this is
//      a latency sample, not a load step);
//   4  for each scenario — `login` (the anonymous sign-in page) and `dashboard` (the org home, signed
//      in) — runs a closed loop at each concurrency for --step-seconds, sampling the RSS of the
//      process tree listening on --port and the box's MemAvailable every 500 ms;
//   5  names the knee: the last step whose throughput was still >= 10% above the step before it,
//      with no errors and p95 under 5 s. A run stops early once errors pass 20% or p95 passes 10 s.
//
// A 3xx on the dashboard is an ERROR, not a success: it means the session or the terms gate bounced
// the request and the step measured a redirect rather than the page.
//
// --signin-base is also for a production build, which sends sign-in codes by email and never logs
// them: the OTP sign-in then goes through the branch env's own development console (whose --log holds
// the codes), and the session cookie it sets is carried to --base. Both servers read the same
// database and auth secret, so the session is the same session. The full-sign-in samples are then
// timed against --signin-base, and the result says so.
//
// --cf-ip is for a PRODUCTION build: behind the tunnel, auth refuses a request that carries no
// `cf-connecting-ip`, which Cloudflare sets in production. The script then sends one from the RFC 2544
// benchmark range (198.18.0.0/15) — the setup on 198.18.255.1, each load worker on its own address —
// so the auth rate limiter sees many clients, as it would at launch, rather than one.
//
// It prints a Markdown table and, with --out, writes the full result as JSON. It never prints the
// OTP or the session cookie.

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
	options: {
		base: { type: "string" },
		"signin-base": { type: "string" },
		origin: { type: "string" },
		log: { type: "string" },
		email: { type: "string" },
		port: { type: "string" },
		steps: { type: "string", default: "1,2,4,8,16,32,64" },
		"step-seconds": { type: "string", default: "20" },
		"signin-samples": { type: "string", default: "3" },
		label: { type: "string", default: "env" },
		"accept-terms": { type: "boolean", default: false },
		"cf-ip": { type: "boolean", default: false },
		repo: { type: "string", default: process.cwd() },
		out: { type: "string" },
		help: { type: "boolean", short: "h", default: false },
	},
});

if (args.help) {
	const src = readFileSync(new URL(import.meta.url), "utf8");
	process.stdout.write(
		`${src
			.split("\n")
			.filter((l) => l.startsWith("//"))
			.slice(2, 14)
			.map((l) => l.replace(/^\/\/ ?/, ""))
			.join("\n")}\n`,
	);
	process.exit(0);
}

for (const required of ["base", "origin", "log", "email"]) {
	if (!args[required]) {
		console.error(`✗ --${required} is required (--help for usage)`);
		process.exit(2);
	}
}

const BASE = args.base.replace(/\/$/, "");
const ORIGIN = args.origin.replace(/\/$/, "");
const SIGNIN_BASE = (args["signin-base"] ?? args.base).replace(/\/$/, "");
const PORT = args.port ?? new URL(BASE).port;
const STEPS = args.steps.split(",").map((s) => Number.parseInt(s, 10));
const STEP_MS = Number.parseInt(args["step-seconds"], 10) * 1000;
const SIGNIN_SAMPLES = Number.parseInt(args["signin-samples"], 10);

/** The client-IP header for one simulated client (worker index), or none without --cf-ip. */
function clientIp(worker) {
	return args["cf-ip"] ? { "cf-connecting-ip": `198.18.${Math.floor(worker / 250)}.${(worker % 250) + 1}` } : {};
}
const SETUP_IP = args["cf-ip"] ? { "cf-connecting-ip": "198.18.255.1" } : {};

/** Cookie jar: name → value, fed from every Set-Cookie the console answers with. */
const jar = new Map();

/** Stores the name=value half of each Set-Cookie header on a response. */
function absorbCookies(res) {
	for (const line of res.headers.getSetCookie()) {
		const [pair] = line.split(";");
		const eq = pair.indexOf("=");
		if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
	}
}

/** Renders the jar as a Cookie request header. */
function cookieHeader() {
	return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** POSTs JSON to a Better Auth endpoint with the Origin the console trusts, keeping cookies. */
async function authPost(route, body) {
	const res = await fetch(`${SIGNIN_BASE}${route}`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: ORIGIN, cookie: cookieHeader(), ...SETUP_IP },
		body: JSON.stringify(body),
		redirect: "manual",
	});
	absorbCookies(res);
	await res.arrayBuffer();
	return res.status;
}

/** Current byte size of the console log, so an OTP search skips codes logged before it. */
function logCursor() {
	try {
		return statSync(args.log).size;
	} catch {
		return 0;
	}
}

/** Escapes a string for embedding in a RegExp. */
function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Polls the console log after `cursor` for the newest sign-in code addressed to `email`. */
async function waitForOtp(cursor, email, timeoutMs = 30_000) {
	const pattern = new RegExp(`${escapeRegExp(email)}[^\\n]*?sign-in code:\\s*(\\d{6})`, "g");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const text = readFileSync(args.log).subarray(cursor).toString("utf8");
		const last = [...text.matchAll(pattern)].at(-1);
		if (last) return last[1];
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error(`no sign-in code for ${email} appeared in ${args.log} within ${timeoutMs} ms`);
}

/** One complete email-OTP sign-in; returns its wall time in ms. Throws on any non-2xx. */
async function signIn(email) {
	const t0 = performance.now();
	const cursor = logCursor();
	const sent = await authPost("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
	if (sent >= 300) throw new Error(`send-verification-otp answered ${sent}`);
	const otp = await waitForOtp(cursor, email);
	const verified = await authPost("/api/auth/sign-in/email-otp", { email, otp });
	if (verified >= 300) throw new Error(`sign-in/email-otp answered ${verified}`);
	return performance.now() - t0;
}

/** GETs a path with the session cookie and no redirect following; returns status and Location. */
async function probe(route) {
	const res = await fetch(`${BASE}${route}`, { headers: { cookie: cookieHeader(), ...SETUP_IP }, redirect: "manual" });
	await res.arrayBuffer();
	return { status: res.status, location: res.headers.get("location") ?? "" };
}

/**
 * Ticks the clickwrap once through the real /accept-terms form, in the console's own Playwright,
 * with this script's session cookies. Only reached when the dashboard redirects there.
 */
async function acceptTerms() {
	const require = createRequire(path.join(args.repo, "apps/console/package.json"));
	const { chromium } = require("@playwright/test");
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({ baseURL: BASE });
		await context.addCookies([...jar].map(([name, value]) => ({ name, value, url: BASE })));
		const page = await context.newPage();
		await page.goto("/accept-terms");
		await page.getByText(/I have read and accept/i).first().click();
		await page.getByRole("button", { name: "Accept and continue" }).click();
		await page.waitForURL((url) => url.pathname !== "/accept-terms", { timeout: 60_000, waitUntil: "commit" });
	} finally {
		await browser.close();
	}
}

/** The pid listening on PORT, from `ss`. */
function listenerPid() {
	const out = execFileSync("ss", ["-ltnpH", `sport = :${PORT}`], { encoding: "utf8" });
	const m = out.match(/pid=(\d+)/);
	if (!m) throw new Error(`nothing is listening on :${PORT}`);
	return Number.parseInt(m[1], 10);
}

/** Sum of VmRSS (MB) over `root` and every descendant, read from /proc. */
function treeRssMb(root) {
	const children = new Map();
	const rss = new Map();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const status = readFileSync(`/proc/${entry}/status`, "utf8");
			const ppid = Number.parseInt(status.match(/^PPid:\s+(\d+)/m)?.[1] ?? "0", 10);
			const kb = Number.parseInt(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? "0", 10);
			const pid = Number.parseInt(entry, 10);
			rss.set(pid, kb);
			if (!children.has(ppid)) children.set(ppid, []);
			children.get(ppid).push(pid);
		} catch {
			// The process exited between readdir and read.
		}
	}
	let total = 0;
	const stack = [root];
	while (stack.length) {
		const pid = stack.pop();
		total += rss.get(pid) ?? 0;
		stack.push(...(children.get(pid) ?? []));
	}
	return Math.round(total / 1024);
}

/** The box's MemAvailable in MB. */
function memAvailableMb() {
	const kb = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)/m)?.[1] ?? "0";
	return Math.round(Number.parseInt(kb, 10) / 1024);
}

/** The p-th percentile (0..100) of a sorted array. */
function pct(sorted, p) {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** Runs `concurrency` closed-loop workers against `route` for STEP_MS; returns the step's numbers. */
async function runStep(scenario, route, concurrency, authed) {
	const pid = listenerPid();
	const latencies = [];
	const statuses = {};
	let errors = 0;
	let rssPeak = 0;
	let availMin = Number.POSITIVE_INFINITY;
	const sample = () => {
		rssPeak = Math.max(rssPeak, treeRssMb(pid));
		availMin = Math.min(availMin, memAvailableMb());
	};
	sample();
	const sampler = setInterval(sample, 500);
	const session = authed ? { cookie: cookieHeader() } : {};
	const deadline = performance.now() + STEP_MS;
	const worker = async (_, index) => {
		const headers = { ...session, ...clientIp(index) };
		while (performance.now() < deadline) {
			const t0 = performance.now();
			// A failed request is keyed by its cause (`ERR:ECONNRESET`, `ERR:TimeoutError`), so a
			// connection-level failure is named in the result rather than counted as an anonymous 0.
			let status = "";
			try {
				const res = await fetch(`${BASE}${route}`, {
					headers,
					redirect: "manual",
					signal: AbortSignal.timeout(30_000),
				});
				await res.arrayBuffer();
				status = String(res.status);
			} catch (err) {
				const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
				const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
				status = `ERR:${code ?? (cause instanceof Error ? cause.name : "unknown")}`;
			}
			latencies.push(performance.now() - t0);
			statuses[status] = (statuses[status] ?? 0) + 1;
			if (status !== "200") errors += 1;
		}
	};
	const t0 = performance.now();
	await Promise.all(Array.from({ length: concurrency }, worker));
	const elapsed = (performance.now() - t0) / 1000;
	clearInterval(sampler);
	sample();
	latencies.sort((a, b) => a - b);
	const ok = latencies.length - errors;
	return {
		scenario,
		concurrency,
		requests: latencies.length,
		rps: Math.round((ok / elapsed) * 10) / 10,
		errorRate: latencies.length ? Math.round((errors / latencies.length) * 1000) / 10 : 0,
		p50: Math.round(pct(latencies, 50)),
		p95: Math.round(pct(latencies, 95)),
		p99: Math.round(pct(latencies, 99)),
		rssPeakMb: rssPeak,
		boxAvailMinMb: availMin,
		statuses,
	};
}

/** The last step that still scaled: >=10% more rps than the one before, no errors, p95 < 5 s. */
function knee(steps) {
	let best = steps[0];
	for (let i = 1; i < steps.length; i++) {
		const s = steps[i];
		const scaled = s.rps >= best.rps * 1.1 && s.errorRate === 0 && s.p95 < 5000;
		if (!scaled) break;
		best = s;
	}
	return best;
}

/** Runs every step of one scenario, warming the route first and stopping once it is saturated. */
async function scenario(name, route, authed) {
	// Warm-up: a dev server compiles a route on its first request; that compile is not load.
	for (let i = 0; i < 3; i++) {
		await fetch(`${BASE}${route}`, { headers: { ...(authed ? { cookie: cookieHeader() } : {}), ...SETUP_IP } });
	}
	const steps = [];
	for (const c of STEPS) {
		const step = await runStep(name, route, c, authed);
		steps.push(step);
		console.error(
			`  ${name} c=${c}: ${step.rps} rps, p95 ${step.p95} ms, err ${step.errorRate}%, rss ${step.rssPeakMb} MB`,
		);
		if (step.errorRate > 20 || step.p95 > 10_000) break;
		await new Promise((r) => setTimeout(r, 3000));
	}
	return { steps, knee: knee(steps) };
}

const result = {
	label: args.label,
	base: BASE,
	startedAt: new Date().toISOString(),
	stepSeconds: STEP_MS / 1000,
	node: process.version,
	boxMemTotalMb: Math.round(
		Number.parseInt(readFileSync("/proc/meminfo", "utf8").match(/^MemTotal:\s+(\d+)/m)?.[1] ?? "0", 10) / 1024,
	),
	idleRssMb: treeRssMb(listenerPid()),
};

result.signInBase = SIGNIN_BASE;
console.error(`→ signing in ${args.email} through ${SIGNIN_BASE}`);
await signIn(args.email);
let root = await probe("/");
if (root.status < 300 || root.status >= 400) throw new Error(`/ answered ${root.status}, expected a redirect to the org`);
let dashboard = new URL(root.location, BASE).pathname;
let check = await probe(dashboard);
if (check.location.includes("/accept-terms")) {
	if (!args["accept-terms"]) throw new Error("the dashboard redirects to /accept-terms; rerun with --accept-terms");
	console.error("→ accepting the current Terms through /accept-terms");
	await acceptTerms();
	root = await probe("/");
	dashboard = new URL(root.location, BASE).pathname;
	check = await probe(dashboard);
}
if (check.status !== 200) throw new Error(`${dashboard} answered ${check.status} (${check.location})`);
result.dashboardRoute = "/<org>";

result.signIn = [];
for (let i = 0; i < SIGNIN_SAMPLES; i++) {
	try {
		result.signIn.push(Math.round(await signIn(args.email)));
	} catch (err) {
		result.signIn.push(`failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}
console.error(`→ full OTP sign-ins (ms): ${result.signIn.join(", ")}`);

console.error("→ scenario login (anonymous GET /login)");
result.login = await scenario("login", "/login", false);
console.error("→ scenario dashboard (signed-in GET /<org>)");
result.dashboard = await scenario("dashboard", dashboard, true);
result.finishedAt = new Date().toISOString();

/** The non-200 outcomes of a step, e.g. ` (ERR:ECONNRESET ×12)`, or nothing when there were none. */
function errorCauses(step) {
	const bad = Object.entries(step.statuses).filter(([k]) => k !== "200");
	return bad.length ? ` (${bad.map(([k, n]) => `${k} ×${n}`).join(", ")})` : "";
}

const rows = [...result.login.steps, ...result.dashboard.steps].map(
	(s) =>
		`| ${s.scenario} | ${s.concurrency} | ${s.requests} | ${s.rps} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.errorRate}%${errorCauses(s)} | ${s.rssPeakMb} | ${s.boxAvailMinMb} |`,
);
const kneeLine = (s) =>
	`${s.scenario}: knee at concurrency ${s.concurrency} — ${s.rps} rps, p95 ${s.p95} ms, console RSS ${s.rssPeakMb} MB`;
process.stdout.write(
	[
		`### ${result.label} — ${result.startedAt}`,
		"",
		`Idle console RSS ${result.idleRssMb} MB · box memory ${result.boxMemTotalMb} MB · ${result.stepSeconds} s per step · ${result.node}`,
		`Full OTP sign-in (ms, through ${SIGNIN_BASE}): ${result.signIn.join(", ")}`,
		"",
		"| scenario | concurrency | requests | rps | p50 ms | p95 ms | p99 ms | errors | console RSS peak MB | box MemAvailable min MB |",
		"|---|---|---|---|---|---|---|---|---|---|",
		...rows,
		"",
		`- ${kneeLine(result.login.knee)}`,
		`- ${kneeLine(result.dashboard.knee)}`,
		"",
	].join("\n"),
);
if (args.out) writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
