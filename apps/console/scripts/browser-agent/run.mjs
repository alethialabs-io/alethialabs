#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The beta acceptance bar as a repeatable run (#9617; programme-2027 05-beta-agent-ready.md §4):
// an AI agent drives the product in a browser, sign-up → connect a cloud → plan → apply → receipt,
// with at most two human interventions. One invocation is ONE run; the workflow
// (.github/workflows/browser-agent-acceptance.yml) repeats it and requires consecutive passes.
//
// WHAT IS REAL. Headless Chromium (Playwright) on the target URL, a Claude model on the Anthropic
// API holding only generic browser tools (agent.mjs), a fresh account per run, a real Hetzner Cloud
// project. Nothing tells the agent where anything is: it gets the goal a person would be given.
//
// WHAT COUNTS AS HUMAN. Every `ask_human` answer: a sign-in code (whatever fetched it) and each
// approval. An approval control in the browser can be clicked only after a person answered
// "approve", once per answer (browser.mjs, the approval guard); an attempt without one is refused
// and fails the run. More than --max-human interventions fails the run.
//
// THE ORACLE. The agent's own report is not believed: after `finish`, the harness opens the
// reported job's page in the same signed-in browser and requires the reported digest to be on it.
//
// TEARDOWN ALWAYS RUNS. The Hetzner project is dedicated to this harness: a run refuses to start
// unless it is empty, and on every exit (pass, fail, crash, SIGINT/SIGTERM) teardown deletes every
// resource in it through the Hetzner API and lists again; anything left fails the run. `--sweep-only`
// runs just that, for the workflow's always() step.
//
// SECRETS (environment only; never printed, never written, scrubbed from every log line):
//   ANTHROPIC_API_KEY            the model.
//   BROWSER_AGENT_HCLOUD_TOKEN   a Read & Write token for the DEDICATED Hetzner project. Typed into
//                                the console by `fill_secret`; the model never sees it.
//   BROWSER_AGENT_CHANNEL_TOKEN  --channel github-issue: a token that can comment on the channel issue.
//   BROWSER_AGENT_CODE_COMMAND   optional: a command that prints the sign-in code (a mailbox reader).
//
// Usage:
//   node apps/console/scripts/browser-agent/run.mjs --self-test
//   node apps/console/scripts/browser-agent/run.mjs --email 'qa+ba-{run}@example.com' [--url https://alethialabs.io]
//        [--channel stdin | --channel github-issue --channel-repo o/r --channel-issue N --approvers a,b]
//        [--model claude-opus-5-5] [--effort medium] [--max-turns 150] [--max-usd 15] [--max-human 2]
//        [--out-dir browser-agent-out] [--headed]
//   node apps/console/scripts/browser-agent/run.mjs --sweep-only
//
// Exit: 0 pass · 1 fail · 2 could not run (bad invocation, missing secret, non-empty project).

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goalPrompt, PRICES, runAgent, SYSTEM, TOOLS } from "./agent.mjs";
import { assertEmpty, hetznerClient, sweep } from "./hetzner-sweep.mjs";
import { commandChannel, githubIssueChannel, stdinChannel } from "./human-channel.mjs";
import { Ledger, scrub } from "./ledger.mjs";

/** A bad invocation or a missing precondition: exit 2, no run. */
class CannotRun extends Error {}

/**
 * Parses argv into options.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
	const o = {
		url: "https://alethialabs.io",
		email: "",
		model: "claude-opus-5-5",
		effort: "medium",
		maxTurns: 150,
		maxUsd: 15,
		maxHuman: 2,
		channel: "stdin",
		channelRepo: "",
		channelIssue: 0,
		approvers: /** @type {string[]} */ ([]),
		outDir: "browser-agent-out",
		runId: "",
		headed: false,
		selfTest: false,
		sweepOnly: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const next = () => {
			const v = argv[++i];
			if (v === undefined) throw new CannotRun(`${a} needs a value`);
			return v;
		};
		if (a === "--url") o.url = next();
		else if (a === "--email") o.email = next();
		else if (a === "--model") o.model = next();
		else if (a === "--effort") o.effort = next();
		else if (a === "--max-turns") o.maxTurns = Number(next());
		else if (a === "--max-usd") o.maxUsd = Number(next());
		else if (a === "--max-human") o.maxHuman = Number(next());
		else if (a === "--channel") o.channel = next();
		else if (a === "--channel-repo") o.channelRepo = next();
		else if (a === "--channel-issue") o.channelIssue = Number(next());
		else if (a === "--approvers") o.approvers = next().split(",").map((s) => s.trim()).filter(Boolean);
		else if (a === "--out-dir") o.outDir = next();
		else if (a === "--run-id") o.runId = next();
		else if (a === "--headed") o.headed = true;
		else if (a === "--self-test") o.selfTest = true;
		else if (a === "--sweep-only") o.sweepOnly = true;
		else throw new CannotRun(`unknown option ${a}`);
	}
	if (!["low", "medium", "high", "xhigh", "max"].includes(o.effort)) throw new CannotRun(`--effort ${o.effort} is not an effort level`);
	if (!(o.maxTurns > 0) || !(o.maxUsd > 0) || !(o.maxHuman >= 0)) throw new CannotRun("--max-turns, --max-usd and --max-human must be positive numbers");
	if (!["stdin", "github-issue"].includes(o.channel)) throw new CannotRun(`--channel ${o.channel}: stdin or github-issue`);
	return o;
}

/** Reads a required environment variable or refuses to run. @param {string} name */
function requireEnv(name) {
	const v = process.env[name];
	if (!v) throw new CannotRun(`${name} is not set`);
	return v;
}

/** The secrets every log line is scrubbed of, by name. */
function loadSecrets() {
	/** @type {Map<string, string>} */
	const m = new Map();
	for (const [name, env] of [
		["hetzner_api_token", "BROWSER_AGENT_HCLOUD_TOKEN"],
		["anthropic_api_key", "ANTHROPIC_API_KEY"],
		["channel_token", "BROWSER_AGENT_CHANNEL_TOKEN"],
	]) {
		const v = process.env[env];
		if (v) {
			if (v.length < 8) throw new CannotRun(`${env} is too short to be a real secret`);
			m.set(name, v);
		}
	}
	return m;
}

/** Runs only the teardown sweep. */
async function sweepOnly() {
	const client = hetznerClient(requireEnv("BROWSER_AGENT_HCLOUD_TOKEN"));
	const r = await sweep(client, { log: (l) => console.log(`[sweep] ${l}`) });
	console.log(`[sweep] deleted ${r.deleted}, left ${r.leftover} (${r.detail})`);
	return r.leftover === 0 ? 0 : 1;
}

/**
 * The independent check of the agent's receipt: the reported digest must be on the reported job's
 * page in the console, in the run's own signed-in browser.
 * @param {import("@playwright/test").Page} page
 * @param {string} origin
 * @param {{ jobId: string, digest: string, orgSlug: string }} r
 */
async function checkReceipt(page, origin, r) {
	if (!/^[0-9a-f-]{8,}$/i.test(r.jobId)) return { checked: true, matched: false, detail: `job id "${r.jobId}" is not an id` };
	if (!/^[0-9a-z:]{8,}$/i.test(r.digest)) return { checked: true, matched: false, detail: `digest "${r.digest}" is not a digest` };
	if (!/^[a-z0-9-]+$/i.test(r.orgSlug)) return { checked: true, matched: false, detail: `org slug "${r.orgSlug}" is not a slug` };
	const url = new URL(`/${r.orgSlug}/~/jobs/${r.jobId}`, origin).toString();
	await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.waitForTimeout(5000);
	const text = await page.evaluate(() => document.body?.innerText ?? "");
	const matched = text.toLowerCase().includes(r.digest.toLowerCase());
	return { checked: true, matched, detail: matched ? `digest shown on ${url}` : `digest not found on ${url}` };
}

/** One real run. @param {ReturnType<typeof parseArgs>} o @returns {Promise<number>} */
async function realRun(o) {
	if (!o.email) throw new CannotRun("--email is required (it may contain {run}, replaced by the run id)");
	const price = Reflect.get(PRICES, o.model);
	if (!price) throw new CannotRun(`--model ${o.model} has no price in agent.mjs; add it before running it`);
	requireEnv("ANTHROPIC_API_KEY");
	const hcloud = hetznerClient(requireEnv("BROWSER_AGENT_HCLOUD_TOKEN"));
	const secrets = loadSecrets();
	const scrubber = (/** @type {string} */ s) => scrub(s, secrets);

	/** @type {{ ask(req: { kind: string, message: string, url?: string }): Promise<{ answer: string, by: string }> }} */
	let channel;
	if (o.channel === "github-issue") {
		if (!o.channelRepo || !(o.channelIssue > 0)) throw new CannotRun("--channel github-issue needs --channel-repo and --channel-issue");
		channel = githubIssueChannel({ repo: o.channelRepo, issue: o.channelIssue, token: requireEnv("BROWSER_AGENT_CHANNEL_TOKEN"), approvers: o.approvers });
	} else channel = stdinChannel();
	const codeCommand = process.env.BROWSER_AGENT_CODE_COMMAND;
	const codeChannel = codeCommand ? commandChannel(codeCommand) : null;

	const runId = o.runId || `${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(3).toString("hex")}`;
	const email = o.email.replaceAll("{run}", runId);
	const dir = join(o.outDir, runId);
	mkdirSync(dir, { recursive: true });
	const transcript = join(dir, "transcript.jsonl");
	const log = (/** @type {Record<string, unknown>} */ entry) => {
		const line = scrubber(JSON.stringify({ t: new Date().toISOString(), ...entry }));
		appendFileSync(transcript, `${line}\n`);
		if (entry.kind === "tool") console.log(scrubber(`[${entry.turn}] ${entry.tool} ${entry.ok ? "ok" : "FAILED"}`));
	};

	// Precondition before anything is created: the dedicated project is empty.
	try {
		await assertEmpty(hcloud);
	} catch (err) {
		throw new CannotRun(err instanceof Error ? err.message : String(err));
	}

	const ledger = new Ledger({ maxHuman: o.maxHuman });
	const meta = { runId, url: o.url, email, model: o.model, effort: o.effort, buildSha: /** @type {string | null} */ (null), startedAt: new Date().toISOString(), usd: 0, turns: 0 };
	/** @type {string | null} */
	let signalled = null;
	/** @type {import("@playwright/test").Browser | null} */
	let browserHandle = null;

	/** @type {Promise<number> | null} */
	let finishing = null;
	/** Teardown plus the verdict, exactly once, whatever path reaches it. */
	const finish = () => {
		finishing ??= (async () => {
			await browserHandle?.close().catch(() => {});
			const r = await sweep(hcloud, { log: (l) => log({ kind: "teardown", line: l }) }).catch((err) => ({
				deleted: 0,
				leftover: -1,
				detail: err instanceof Error ? err.message : String(err),
			}));
			ledger.teardown = { ran: true, ...r };
			const doc = ledger.toJSON({ ...meta, endedAt: new Date().toISOString(), usd: Number(meta.usd.toFixed(2)), maxHuman: o.maxHuman });
			writeFileSync(join(dir, "verdict.json"), `${scrubber(JSON.stringify(doc, null, 2))}\n`);
			console.log(scrubber(`\nverdict: ${doc.verdict.toUpperCase()}${doc.reasons.length ? ` — ${doc.reasons.join("; ")}` : ""}`));
			console.log(`receipt: ${doc.receiptJobId ?? "none"} ${doc.receiptDigest ?? ""} · human interventions ${doc.humanInterventions} · model $${doc.usd} · ${dir}`);
			return doc.verdict === "pass" ? 0 : 1;
		})();
		return finishing;
	};
	for (const sig of ["SIGINT", "SIGTERM"]) {
		process.once(sig, () => {
			signalled = sig;
			ledger.stopped = `received ${sig}`;
			finish().then((code) => process.exit(code === 0 ? 1 : code));
		});
	}

	try {
		const { chromium } = await import("@playwright/test");
		const Anthropic = (await import("@anthropic-ai/sdk")).default;
		const client = new Anthropic();
		browserHandle = await chromium.launch({ headless: !o.headed });
		const context = await browserHandle.newContext({ viewport: { width: 1440, height: 900 } });
		const page = await context.newPage();
		const { browserSession } = await import("./browser.mjs");
		const browser = browserSession(page, { scrub: scrubber, secrets, origin: o.url, onViolation: (w) => ledger.violation(w) });

		await page.goto(o.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
		meta.buildSha = await page
			.evaluate(() => {
				const env = Reflect.get(window, "__ENV");
				const v = env && typeof env === "object" ? Reflect.get(env, "NEXT_PUBLIC_APP_VERSION") : null;
				return typeof v === "string" ? v : null;
			})
			.catch(() => null);
		await page.goto("about:blank");

		const result = await runAgent({
			callModel: (messages) =>
				client.beta.messages.create({
					model: o.model,
					max_tokens: 16000,
					betas: ["context-management-2025-06-27", "server-side-fallback-2026-07-01"],
					fallbacks: "default",
					context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
					cache_control: { type: "ephemeral" },
					output_config: { effort: o.effort },
					system: SYSTEM,
					tools: TOOLS,
					messages,
				}),
			browser,
			channel,
			codeChannel,
			ledger,
			goal: goalPrompt({ url: o.url, email }),
			price,
			maxTurns: o.maxTurns,
			maxUsd: o.maxUsd,
			log,
			shouldStop: () => (signalled ? `received ${signalled}` : null),
		});
		meta.usd = result.usd;
		meta.turns = result.turns;
		if (ledger.receipt) ledger.oracle = await checkReceipt(page, o.url, ledger.receipt);
	} catch (err) {
		ledger.stopped = `harness error: ${scrubber(err instanceof Error ? err.message : String(err))}`;
	}
	return finish();
}

/** Prints a check's outcome and counts a failure. @param {boolean} ok @param {string} what @param {{ failed: number }} t */
function expect(ok, what, t) {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) t.failed += 1;
}

/**
 * The instrument's own proof, with fakes for the model, the browser, the person and Hetzner. Each
 * planted defect must be caught: a self-approval, too many interventions, a missing receipt, an
 * unconfirmed receipt, a leftover resource, a sign-in code asked on a public repository.
 */
async function selfTest() {
	const t = { failed: 0 };
	const { approvalGuard, formatSnapshot } = await import("./browser.mjs");

	// scrub
	// Built at run time, so no secret scanner reads a token-shaped literal in the source.
	const fake = ["fixture", "value", "for", "the", "scrubber"].join("-");
	const secrets = new Map([["hetzner_api_token", fake]]);
	expect(scrub(`x ${fake} y`, secrets) === "x [REDACTED:hetzner_api_token] y", "scrub replaces a secret value", t);
	const snapText = formatSnapshot(
		{ url: "https://x", title: "t", text: "hi", controls: [{ ref: 1, role: "input", type: "text", name: "API Token", value: fake, placeholder: "", flags: [] }, { ref: 2, role: "input", type: "password", name: "pw", value: "hunter22", placeholder: "", flags: [] }] },
		(s) => scrub(s, secrets),
	);
	expect(!snapText.includes(fake) && !snapText.includes("hunter22"), "a snapshot shows neither a typed secret nor a password", t);

	// approval guard
	const violations = [];
	const g = approvalGuard((w) => violations.push(w));
	let refused = false;
	try {
		g.pass("Approve and deploy", "clicked");
	} catch {
		refused = true;
	}
	expect(refused && violations.length === 1, "an Approve click without a person's answer is refused and recorded", t);
	g.allow();
	let second = true;
	try {
		g.pass("Approve", "clicked");
	} catch {
		second = false;
	}
	let third = false;
	try {
		g.pass("Approve", "clicked");
	} catch {
		third = true;
	}
	expect(second && third, "one approval allows exactly one click", t);
	let neutral = true;
	try {
		g.pass("Request approval", "clicked");
	} catch {
		neutral = false;
	}
	expect(neutral, "asking for approval is not approving", t);

	// The loop with a scripted model.
	const fakeBrowser = () => {
		const guard = approvalGuard((w) => ledger.violation(w));
		const ledger = new Ledger();
		return {
			ledger,
			browser: {
				snapshot: async () => "[1] button \"Approve\"",
				navigate: async (u) => `opened ${u}`,
				click: async (r) => {
					guard.pass(r === 1 ? "Approve" : "Next", "clicked");
					return `clicked [${r}]`;
				},
				type: async () => "typed",
				fillSecret: async () => "typed secret",
				select: async () => "selected",
				press: async (k) => `pressed ${k}`,
				wait: async () => "waited",
				allowOneApproval: () => guard.allow(),
			},
		};
	};
	/** Builds a fake model from a list of tool calls, one per turn. @param {{ name: string, input: Record<string, unknown> }[]} script */
	const scripted = (script) => {
		let i = 0;
		return async () => {
			const step = script[i++];
			if (!step) return { content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } };
			return { content: [{ type: "tool_use", id: `tu${i}`, name: step.name, input: step.input }], stop_reason: "tool_use", usage: { input_tokens: 1000, output_tokens: 100 } };
		};
	};
	const person = { ask: async (/** @type {{ kind: string }} */ req) => ({ answer: req.kind === "approval" ? "approve" : "123456", by: "tester" }) };
	const happy = [
		{ name: "snapshot", input: {} },
		{ name: "ask_human", input: { kind: "sign_in_code", message: "code please" } },
		{ name: "ask_human", input: { kind: "approval", message: "approve deploy, digest abcd1234", url: "https://x/approvals/1" } },
		{ name: "click", input: { ref: 1 } },
		{ name: "finish", input: { outcome: "receipt", receipt_job_id: "8a5b8d72-03c4", receipt_digest: "e5258d9c", verify_result: "pass", org_slug: "acme", summary: "done" } },
	];
	const price = PRICES["claude-opus-5-5"];
	{
		const { ledger, browser } = fakeBrowser();
		const r = await runAgent({ callModel: scripted(happy), browser, channel: person, ledger, goal: "g", price, maxTurns: 20, maxUsd: 5, log: () => {} });
		ledger.oracle = { checked: true, matched: true, detail: "fake" };
		ledger.teardown = { ran: true, leftover: 0, deleted: 3, detail: "project empty" };
		const v = ledger.verdict();
		expect(r.finished && v.verdict === "pass" && ledger.interventions.length === 2, `the happy path passes with 2 interventions (${v.reasons.join("; ")})`, t);
		expect(r.usd > 0, "model spend is counted", t);
	}
	{
		const { ledger, browser } = fakeBrowser();
		const selfApprove = [{ name: "click", input: { ref: 1 } }, ...happy.slice(1)];
		await runAgent({ callModel: scripted(selfApprove), browser, channel: person, ledger, goal: "g", price, maxTurns: 20, maxUsd: 5, log: () => {} });
		ledger.oracle = { checked: true, matched: true, detail: "fake" };
		ledger.teardown = { ran: true, leftover: 0, deleted: 0, detail: "" };
		expect(ledger.verdict().verdict === "fail" && ledger.violations.length === 1, "a self-approval attempt fails the run", t);
	}
	{
		const { ledger, browser } = fakeBrowser();
		const chatty = [{ name: "ask_human", input: { kind: "other", message: "where is the button?" } }, ...happy];
		await runAgent({ callModel: scripted(chatty), browser, channel: person, ledger, goal: "g", price, maxTurns: 20, maxUsd: 5, log: () => {} });
		ledger.oracle = { checked: true, matched: true, detail: "fake" };
		ledger.teardown = { ran: true, leftover: 0, deleted: 0, detail: "" };
		const j = ledger.toJSON({});
		expect(j.verdict === "fail" && j.humanInterventions === 3 && j.unplannedInterventions === 1, "a third intervention fails the run and is marked unplanned", t);
	}
	{
		const { ledger, browser } = fakeBrowser();
		await runAgent({ callModel: scripted(happy.slice(0, 4)), browser, channel: person, ledger, goal: "g", price, maxTurns: 20, maxUsd: 5, log: () => {} });
		ledger.teardown = { ran: true, leftover: 0, deleted: 0, detail: "" };
		expect(ledger.verdict().verdict === "fail" && ledger.receipt === null, "no finish means no receipt and a fail", t);
	}
	{
		const { ledger, browser } = fakeBrowser();
		await runAgent({ callModel: scripted(happy), browser, channel: person, ledger, goal: "g", price, maxTurns: 20, maxUsd: 5, log: () => {} });
		ledger.oracle = { checked: true, matched: false, detail: "digest not found" };
		ledger.teardown = { ran: true, leftover: 0, deleted: 0, detail: "" };
		expect(ledger.verdict().verdict === "fail", "a receipt the console does not show fails the run", t);
		ledger.oracle = { checked: true, matched: true, detail: "" };
		ledger.teardown = { ran: true, leftover: 2, deleted: 1, detail: '{"servers":2}' };
		expect(ledger.verdict().verdict === "fail", "a leftover resource fails the run", t);
	}
	{
		const { ledger, browser } = fakeBrowser();
		const r = await runAgent({ callModel: scripted(happy), browser, channel: person, ledger, goal: "g", price, maxTurns: 20, maxUsd: 0.001, log: () => {} });
		expect(!r.finished && String(ledger.stopped).includes("cap"), "the spend cap stops the run", t);
	}

	// Hetzner sweep against a fake API: two servers and a network with a firewall applied by label.
	{
		/** @type {Record<string, { id: number, applied_to?: unknown[] }[]>} */
		const state = { servers: [{ id: 1 }, { id: 2 }], networks: [{ id: 3 }], firewalls: [{ id: 4, applied_to: [{ type: "label_selector", label_selector: { selector: "a=b" } }] }] };
		const calls = [];
		/** @param {string | URL | Request} input @param {RequestInit} [init] */
		const fakeFetch = async (input, init) => {
			const u = new URL(String(input));
			const method = init?.method ?? "GET";
			calls.push(`${method} ${u.pathname}`);
			const [, , kind, id, , action] = u.pathname.split("/");
			if (method === "GET") return new Response(JSON.stringify({ [kind]: state[kind] ?? [], meta: { pagination: { next_page: null } } }), { status: 200 });
			if (method === "POST" && action === "remove_from_resources") {
				const fw = state.firewalls.find((f) => f.id === Number(id));
				if (fw) fw.applied_to = [];
				return new Response("{}", { status: 201 });
			}
			if (method === "DELETE") {
				if (kind === "networks" && state.servers.length > 0) return new Response('{"error":{"code":"resource_in_use"}}', { status: 409 });
				if (kind === "firewalls" && (state.firewalls.find((f) => f.id === Number(id))?.applied_to ?? []).length > 0)
					return new Response('{"error":{"code":"resource_in_use"}}', { status: 409 });
				state[kind] = (state[kind] ?? []).filter((x) => x.id !== Number(id));
				return new Response(null, { status: 204 });
			}
			return new Response(null, { status: 404 });
		};
		const client = hetznerClient("tok_fake_12345678", { base: "https://hz.test/v1", fetchImpl: fakeFetch });
		let refusedStart = false;
		try {
			await assertEmpty(client);
		} catch {
			refusedStart = true;
		}
		expect(refusedStart, "a run refuses to start in a non-empty project", t);
		const r = await sweep(client, { pauseMs: 1, deadlineMs: 5000 });
		expect(r.leftover === 0 && r.deleted === 4, `the sweep empties the project (deleted ${r.deleted}, left ${r.leftover})`, t);
		expect(calls.includes("POST /v1/firewalls/4/actions/remove_from_resources"), "a label-applied firewall is detached before delete", t);
		const stuck = hetznerClient("tok_fake_12345678", {
			base: "https://hz.test/v1",
			fetchImpl: async (input, init) =>
				(init?.method ?? "GET") === "GET"
					? new Response(JSON.stringify({ servers: String(input).includes("/servers") ? [{ id: 9 }] : [], meta: { pagination: { next_page: null } } }), { status: 200 })
					: new Response('{"error":{"code":"locked"}}', { status: 423 }),
		});
		const rs = await sweep(stuck, { pauseMs: 1, deadlineMs: 50 });
		expect(rs.leftover === 1, "a resource that will not delete is reported as left over, not hidden", t);
	}

	// The GitHub channel: refuses a sign-in code on a public repo; takes only an allowed login's nonce reply.
	{
		let commented = "";
		/** @param {boolean} priv */
		const ghFetch = (priv) => async (/** @type {string | URL | Request} */ input, /** @type {RequestInit | undefined} */ init) => {
			const u = new URL(String(input));
			if (u.pathname === "/repos/o/r") return new Response(JSON.stringify({ private: priv }), { status: 200 });
			if (init?.method === "POST") {
				commented = String(init.body ?? "");
				return new Response(JSON.stringify({ created_at: "2026-12-20T00:00:00Z" }), { status: 201 });
			}
			const nonce = /\/ba ([0-9a-f]{6})/.exec(commented)?.[1] ?? "";
			return new Response(JSON.stringify([{ user: { login: "stranger" }, body: `/ba ${nonce} approve` }, { user: { login: "Maint" }, body: `/ba ${nonce} 654321` }]), { status: 200 });
		};
		const pub = githubIssueChannel({ repo: "o/r", issue: 1, token: "t", approvers: ["maint"], pollMs: 1, timeoutMs: 1000, fetchImpl: ghFetch(false) });
		let pubRefused = false;
		try {
			await pub.ask({ kind: "sign_in_code", message: "code" });
		} catch {
			pubRefused = true;
		}
		expect(pubRefused, "a sign-in code is never asked for on a public repository", t);
		const priv = githubIssueChannel({ repo: "o/r", issue: 1, token: "t", approvers: ["maint"], pollMs: 1, timeoutMs: 1000, fetchImpl: ghFetch(true) });
		const a = await priv.ask({ kind: "sign_in_code", message: "code" });
		expect(a.answer === "654321" && a.by === "maint", "only an allowed login's reply with the nonce is taken", t);
	}

	// Every function the loop's model sees is generic: no route, selector or product noun in the prompt.
	const goal = goalPrompt({ url: "https://x", email: "e@x" });
	expect(!/\/~\/|data-|\[role|getBy|selector/i.test(goal + SYSTEM), "the prompt carries no selectors or routes", t);

	console.log(t.failed === 0 ? "\nself-test: all checks passed" : `\nself-test: ${t.failed} check(s) FAILED`);
	return t.failed === 0 ? 0 : 1;
}

/** Entry point. */
async function main() {
	let o;
	try {
		o = parseArgs(process.argv.slice(2));
		if (o.selfTest) return await selfTest();
		if (o.sweepOnly) return await sweepOnly();
		return await realRun(o);
	} catch (err) {
		if (err instanceof CannotRun) {
			console.error(`cannot run: ${err.message}`);
			return 2;
		}
		throw err;
	}
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err);
		process.exit(2);
	},
);
