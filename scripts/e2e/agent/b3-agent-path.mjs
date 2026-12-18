#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// pnpm b3:agent-path — beta predicate B3's agent half (#9247; docs/beta/README.md §B3).
//
// WHAT IT MEASURES. The golden path, driven by an outside agent through the public MCP endpoint
// `<console>/api/mcp`, against a real cloud, with every apply and destroy approved by a person in the
// console. It is AGT-L10's tier 2 (spec agent-surface.md §7: "the same script against real Hetzner,
// then request_destroy and a second approval"): tier 1 (apps/console/tests/agent-evals/) runs the
// same order against a stub runner on every PR; this runs it against the product.
//
// THE AGENT IS A SCRIPT, NOT A MODEL, on purpose and as the spec's tier 2 says. B3 measures whether
// the product can be driven from outside over MCP; a model's choices would make a red run
// unreproducible, and would spend tokens on a question the tool contract already answers. Which
// clients and models can connect is a different question, answered by `pnpm mcp:matrix` (AGT-L6).
// The order is the one the server's own instructions give:
//
//   validate_design → create_project → get_resource project (the environment id) → plan →
//   wait_for_job → get_plan_result → request_apply → [A PERSON APPROVES] → request_apply →
//   wait_for_job (deploy) → list_resources cluster (running) → plan destroy → wait_for_job →
//   get_plan_result → request_destroy → [A PERSON APPROVES, typing the environment name] →
//   request_destroy → wait_for_job (destroy) → get_resource project (destroyed)
//
// THE APPROVAL MODEL IS NOT WEAKENED. No tool approves and this script calls none that could. At each
// approval it prints the approve link and the 8-character digest, and polls `wait_for_job` until the
// server reports the approval decided. The person opens the link in a signed-in console, compares the
// digest, and approves; the queue gate then refuses any DEPLOY or DESTROY without that consumed
// approval. Nothing here can tell WHO approved — the MCP surface does not say — so `approvedBy` is
// what the operator states with `--approved-by`, and the script writes a pass only when the server
// reported BOTH approvals `approved` and both jobs then ran to SUCCESS. Run it with a person at the
// console: the maintainer, or a cohort member in their own organization.
//
// THE TOKEN. `--login` signs in through the browser as the console's published "Alethia agent-path
// run" client (apps/console/lib/agents/agent-path-client.ts: scopes read design plan apply destroy);
// a person consents. Otherwise ALETHIA_MCP_TOKEN (or --token-env) holds an MCP OAuth access token
// for `/api/mcp` with those scopes. Either way the token stays in this process's memory: it is never
// printed or written, and nothing recorded carries it.
//
// WHAT IT WRITES. One evidence record, docs/beta/evidence/b3/<YYYY-MM-DD>-<cloud>-agent.md (README
// "Where records live"), validated against docs/beta/evidence-schema.json by the rollup's own
// validator before it is written; and beside it `<same name>.transcript.json`: every tool call in
// order with its arguments and a SUMMARY of its answer (status, ids, digest prefix, counts — never
// the full result). A run that fails after sign-in still writes its record, with `verdict: fail`: a
// failed observation is an observation. Commit both files.
//
// WHAT IT COSTS. One small cluster for the length of the run: one node, no add-ons. Hetzner cpx22 is
// cents an hour; Azure Standard_D2s_v5 runs on the sponsored credits. The spend is the cloud
// account's connected to the organization you sign in to, not this machine's. If a run fails after
// the deploy started, the script still requests the destroy and waits for the second approval; if
// that cannot finish it says so, loudly, and names the project to clean up.
//
// Usage:
//   pnpm b3:agent-path --cloud hetzner --cloud-identity <id> --approved-by maintainer --login
//   pnpm b3:agent-path --cloud azure   --cloud-identity <id> --approved-by maintainer --login
//   pnpm b3:agent-path --self-test     # the whole path against a built-in fake console; no network
//
// Options:
//   --url <origin>            Console origin (default https://alethialabs.io). http only for localhost.
//   --cloud <slug>            hetzner, azure, aws or gcp.
//   --cloud-identity <id>     The connected cloud account to deploy into (list_resources cloud_identity).
//   --region <code>           Default: nbg1 (hetzner), swedencentral (azure), eu-west-1 (aws), europe-west1 (gcp).
//   --instance-type <type>    Default: cpx22, Standard_D2s_v5, t3.medium, e2-standard-2.
//   --approved-by <who>       maintainer or cohort: who is at the console approving; or
//                             operator-on-instruction when the operating session clicks them on the
//                             maintainer's instruction (docs/beta/README.md §B3). Required.
//   --build-sha <sha>         The console build under test. Default: the head of the newest
//                             successful `Deploy Console` run on main (gh), for the production origin.
//   --login                   Sign in through the browser as the agent-path client.
//   --token-env <NAME>        Environment variable holding the bearer (default ALETHIA_MCP_TOKEN).
//   --approval-timeout <s>    How long to wait for each approval (default 1800).
//   --job-timeout <s>         How long to wait for each deploy or destroy (default 3600).
//   --out-dir <dir>           Where the record goes (default docs/beta/evidence/b3).
//   --no-record               Run, print the verdict, write nothing.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PATH_CLIENT_PATH, AGENT_PATH_SCOPES, login } from "../../mcp-matrix/oauth.mjs";
import { parseFrontMatter, validateAgainstSchema } from "../../programme-rollup.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SCHEMA_PATH = join(REPO_ROOT, "docs/beta/evidence-schema.json");
const INSTRUMENT = "scripts/e2e/agent/b3-agent-path.mjs";
const DEFAULT_ORIGIN = "https://alethialabs.io";
/** The modern MCP revision; every request carries its `_meta` envelope (see tests/agent-evals/harness.ts). */
const MCP_REVISION = "2026-07-28";

/** Per-cloud defaults: one small node, in a region the e2e accounts accept creates in. */
const CLOUD_DEFAULTS = {
	hetzner: { region: "nbg1", instanceType: "cpx22" },
	azure: { region: "swedencentral", instanceType: "Standard_D2s_v5" },
	aws: { region: "eu-west-1", instanceType: "t3.medium" },
	gcp: { region: "europe-west1", instanceType: "e2-standard-2" },
};

/** Thrown for a bad invocation; printed without a stack. */
class UsageError extends Error {}

/** Thrown when the path stops; carries the step that stopped it. */
class PathStopped extends Error {
	/** @param {string} step @param {string} message */
	constructor(step, message) {
		super(`${step}: ${message}`);
		this.step = step;
	}
}

// ── arguments ─────────────────────────────────────────────────────────────────────────────────────

/** Parses argv into options; throws UsageError on a bad flag. */
export function parseArgs(argv) {
	const opts = {
		url: DEFAULT_ORIGIN,
		cloud: null,
		cloudIdentity: null,
		region: null,
		instanceType: null,
		approvedBy: null,
		buildSha: null,
		login: false,
		tokenEnv: "ALETHIA_MCP_TOKEN",
		approvalTimeoutS: 1800,
		jobTimeoutS: 3600,
		outDir: join(REPO_ROOT, "docs/beta/evidence/b3"),
		record: true,
		selfTest: false,
	};
	const takes = (i) => {
		const value = argv[i + 1];
		if (value === undefined || value.startsWith("--")) throw new UsageError(`${argv[i]} needs a value`);
		return value;
	};
	const seconds = (i) => {
		const n = Number(takes(i));
		if (!Number.isInteger(n) || n <= 0) throw new UsageError(`${argv[i]} needs a positive whole number of seconds`);
		return n;
	};
	for (let i = 0; i < argv.length; i++) {
		switch (argv[i]) {
			case "--url": opts.url = takes(i); i++; break;
			case "--cloud": opts.cloud = takes(i); i++; break;
			case "--cloud-identity": opts.cloudIdentity = takes(i); i++; break;
			case "--region": opts.region = takes(i); i++; break;
			case "--instance-type": opts.instanceType = takes(i); i++; break;
			case "--approved-by": opts.approvedBy = takes(i); i++; break;
			case "--build-sha": opts.buildSha = takes(i); i++; break;
			case "--login": opts.login = true; break;
			case "--token-env": opts.tokenEnv = takes(i); i++; break;
			case "--approval-timeout": opts.approvalTimeoutS = seconds(i); i++; break;
			case "--job-timeout": opts.jobTimeoutS = seconds(i); i++; break;
			case "--out-dir": opts.outDir = resolve(takes(i)); i++; break;
			case "--no-record": opts.record = false; break;
			case "--self-test": opts.selfTest = true; break;
			default: throw new UsageError(`unknown option ${argv[i]}`);
		}
	}
	if (opts.selfTest) return opts;
	if (!opts.cloud || !(opts.cloud in CLOUD_DEFAULTS)) throw new UsageError(`--cloud must be one of ${Object.keys(CLOUD_DEFAULTS).join(", ")}`);
	if (!opts.cloudIdentity) throw new UsageError("--cloud-identity is required (list_resources kind cloud_identity names them)");
	if (!["maintainer", "cohort", "operator-on-instruction"].includes(opts.approvedBy)) {
		throw new UsageError("--approved-by must be maintainer or cohort (the person at the console who approves), or operator-on-instruction (the operating session clicks the approvals in the maintainer's console on their instruction). This script never approves: no MCP tool can.");
	}
	if (opts.buildSha !== null && !/^[0-9a-f]{40}$/.test(opts.buildSha)) throw new UsageError("--build-sha must be a full 40-character lowercase SHA");
	opts.region ??= CLOUD_DEFAULTS[opts.cloud].region;
	opts.instanceType ??= CLOUD_DEFAULTS[opts.cloud].instanceType;
	return opts;
}

/** The MCP endpoint for `url`, which may be an origin or the endpoint itself. Refuses http off loopback. */
export function mcpEndpoint(url) {
	const u = new URL(url);
	const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1";
	if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new UsageError(`${url}: https only, except on localhost`);
	return `${u.origin}/api/mcp`;
}

// ── the design ────────────────────────────────────────────────────────────────────────────────────

/**
 * The default OpenTofu release, read from the compat matrix the console's own default comes from
 * (apps/console/lib/compat/iac-engine.ts), so the design never names a version the product dropped.
 */
export function defaultIacVersion() {
	const matrix = JSON.parse(readFileSync(join(REPO_ROOT, "packages/core/compat/matrix.json"), "utf8"));
	const engines = Array.isArray(matrix.engines) ? matrix.engines : [];
	const tofu = engines.find((e) => e?.id === "opentofu");
	if (!tofu?.default) throw new Error("packages/core/compat/matrix.json has no opentofu engine with a default");
	return tofu.default;
}

/**
 * The smallest design that is still the golden path: a network and a one-node cluster, nothing else.
 * Every other component is empty, so a pass measures the path, not an add-on.
 */
export function goldenDesign({ name, region, cloudIdentity, instanceType }) {
	return {
		project: {
			project_name: name,
			environment_stage: "development",
			region,
			cloud_identity_id: cloudIdentity,
			webhook_ca_consumers: [],
			iac_version: defaultIacVersion(),
		},
		// The board's save schema requires the repositories object; an empty one is a cluster with no
		// GitOps destination, which is all the golden path needs.
		repositories: {},
		network: { provision_network: true, cidr_block: "10.0.0.0/16", single_nat_gateway: true },
		cluster: {
			cluster_version: "1.35",
			instance_types: [instanceType],
			node_min_size: 1,
			node_max_size: 1,
			node_desired_size: 1,
			cluster_admins: [],
			provider_config: {},
		},
		dns: { enabled: false },
		source_repos: [],
		databases: [],
		caches: [],
		queues: [],
		topics: [],
		nosql_tables: [],
		secrets: [],
		storage_buckets: [],
		container_registries: [],
		helm_registries: [],
		services: [],
	};
}

// ── the MCP connection ────────────────────────────────────────────────────────────────────────────

/** The JSON-RPC message in `text`: a JSON body, or the last `data:` event of an SSE stream. */
export function parseRpcBody(text) {
	const trimmed = text.trim();
	if (trimmed.startsWith("{")) return JSON.parse(trimmed);
	const events = trimmed.split(/\n\n+/).map((block) => block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n")).filter(Boolean);
	for (let i = events.length - 1; i >= 0; i--) {
		const parsed = JSON.parse(events[i]);
		if (parsed && typeof parsed === "object" && "id" in parsed) return parsed;
	}
	throw new Error("the response carried no JSON-RPC message");
}

/** A summary of a tool result safe to commit: statuses, ids, counts and the digest prefix only. */
export function summarize(result) {
	const keep = ["status", "subject", "done", "stage", "job_id", "approval_id", "project_id", "digest_prefix", "expires_at", "revision", "adds", "changes", "destroys", "kind", "environment_id"];
	const out = {};
	for (const key of keep) if (result && key in result) out[key] = result[key];
	if (result && Array.isArray(result.errors)) out.errors = result.errors.length;
	if (result && Array.isArray(result.items)) out.items = result.items.length;
	if (result && result.resource && typeof result.resource === "object") {
		const r = result.resource;
		out.resource = { id: r.id ?? r.project_id ?? null, status: r.status ?? null };
	}
	return out;
}

/** How many times one JSON-RPC request is tried when the server sends no answer. */
const RPC_ATTEMPTS = 5;

/**
 * A connection to `/api/mcp` as one bearer. Every call goes in `transcript`, summarized; a refusal
 * comes back as `{ ok: false }`, never thrown, because an agent reads a refusal and decides.
 */
export class McpConnection {
	/** @param {string} endpoint @param {string} token @param {typeof fetch} fetchImpl @param {(ms: number) => Promise<void>} pause */
	constructor(endpoint, token, fetchImpl = fetch, pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
		this.endpoint = endpoint;
		this.token = token;
		this.fetchImpl = fetchImpl;
		this.pause = pause;
		/** Gets a new bearer when this one expires; null means an expired token is a failure. */
		this.renew = null;
		this.nextId = 1;
		this.transcript = [];
	}

	/** Posts one JSON-RPC request; returns the parsed response. */
	async rpc(method, params) {
		const id = this.nextId++;
		const headers = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${this.token}`,
			"mcp-protocol-version": MCP_REVISION,
			"mcp-method": method,
		};
		if (method === "tools/call") headers["mcp-name"] = params.name;
		const envelope = {
			"io.modelcontextprotocol/protocolVersion": MCP_REVISION,
			"io.modelcontextprotocol/clientInfo": { name: "alethia-b3-agent-path", version: "1" },
			"io.modelcontextprotocol/clientCapabilities": {},
		};
		const body = JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope } });
		// A run waits on people for up to an hour, polling all the while, so one dropped connection or
		// one gateway 5xx must not end it: on 2026-12-10 a single "fetch failed" during the destroy
		// approval killed a run with a live AKS cluster behind it. Only failures where the server sent
		// no answer are retried; a tool's own refusal is an answer and is returned as-is.
		let res;
		for (let attempt = 1; ; attempt++) {
			try {
				res = await this.fetchImpl(this.endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(90_000) });
				if (![502, 503, 504].includes(res.status) || attempt >= RPC_ATTEMPTS) break;
			} catch (err) {
				if (attempt >= RPC_ATTEMPTS) throw err;
			}
			await this.pause(2_000 * attempt);
		}
		const text = await res.text();
		try {
			return parseRpcBody(text);
		} catch {
			// The body is the server's, never the token's; cut it short all the same.
			throw new Error(`${method} answered HTTP ${res.status} without JSON-RPC: ${text.slice(0, 300)}`);
		}
	}

	/** The tool names this connection is offered. */
	async listTools() {
		const res = await this.rpc("tools/list", {});
		if (res.error) throw new Error(`tools/list: ${res.error.message}`);
		return (res.result?.tools ?? []).map((t) => t.name);
	}

	/**
	 * Calls tool `name`; returns `{ ok, result }` or `{ ok: false, error, message }`. When the bearer has
	 * expired and `this.renew` is set, renews it once and repeats the call: an access token lives an
	 * hour, and a person may take longer than that to approve (on 2026-12-10 one approval took two
	 * hours). With `--login`, renewing is the refresh grant (#9287), and a browser sign-in only when
	 * the refresh is refused.
	 */
	async call(name, args) {
		const at = new Date().toISOString();
		let res = await this.rpc("tools/call", { name, arguments: args });
		if (this.renew && res.error && /token expired/i.test(String(res.error.message ?? ""))) {
			this.token = await this.renew();
			res = await this.rpc("tools/call", { name, arguments: args });
		}
		let outcome;
		if (res.error) outcome = { ok: false, error: `rpc_${res.error.code}`, message: res.error.message };
		else if (res.result?.isError) {
			const text = (res.result.content ?? []).find((p) => typeof p.text === "string")?.text ?? "";
			let parsed = null;
			try { parsed = JSON.parse(text); } catch { /* plain text */ }
			outcome = parsed && typeof parsed.error === "string" ? { ok: false, error: parsed.error, message: String(parsed.message ?? "") } : { ok: false, error: "tool_error", message: text.slice(0, 500) };
		} else outcome = { ok: true, result: res.result?.structuredContent ?? {} };
		this.transcript.push({ at, tool: name, args, outcome: outcome.ok ? { ok: true, result: summarize(outcome.result) } : outcome });
		return outcome;
	}
}

/**
 * How an expired bearer is renewed: by `refresh` (the refresh grant, no browser), and only when that
 * is missing or refused, by `signInAgain` (a browser sign-in). Once a refresh has been refused its
 * refresh token is dead, so the next renewal refreshes through the session the sign-in returned.
 * `signInAgain` resolves with `{ accessToken, refresh }`.
 */
export function renewer(refresh, signInAgain, log = () => {}) {
	let current = refresh;
	return async () => {
		if (current) {
			try {
				return await current();
			} catch (err) {
				log(`refreshing the access token failed (${err instanceof Error ? err.message : String(err)}); signing in again in the browser.`);
			}
		}
		const session = await signInAgain();
		current = session.refresh;
		return session.accessToken;
	};
}

// ── the path ──────────────────────────────────────────────────────────────────────────────────────

/** `sleep(ms)`. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the golden path through `conn`. `say(line)` reports progress to the operator; `now()` and
 * `pause(ms)` are injectable so the self-test runs in milliseconds. Returns what happened; never
 * throws for a product refusal — that is a `fail`, recorded.
 */
export async function runPath(conn, opts, { say = (l) => console.log(l), now = () => Date.now(), pause = sleep } = {}) {
	const steps = [];
	const run = { steps, projectId: null, environmentId: null, approvals: [], deployJobId: null, destroyJobId: null, cleanupNeeded: false, stoppedAt: null, reason: null };
	const step = (name, ok, detail) => {
		steps.push({ step: name, ok, detail, at: new Date(now()).toISOString() });
		say(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
	};
	const must = (name, outcome) => {
		if (!outcome.ok) throw new PathStopped(name, `${outcome.error}: ${outcome.message}`);
		return outcome.result;
	};

	/** Polls wait_for_job on a job until it is done or `timeoutS` passes; returns the last status. */
	const waitJob = async (jobId, timeoutS) => {
		const deadline = now() + timeoutS * 1000;
		let last = "UNKNOWN";
		while (now() < deadline) {
			const r = must("wait_for_job", await conn.call("wait_for_job", { job_id: jobId, timeout_s: 50 }));
			last = r.status;
			if (r.done) return last;
			await pause((r.next_poll_s ?? 5) * 1000);
		}
		return `TIMEOUT (last ${last})`;
	};

	/** Shows the approval to the person and waits for their decision; returns the server's status. */
	const awaitPerson = async (kind, req) => {
		say("");
		say(`  ── ${kind.toUpperCase()} NEEDS A PERSON ──`);
		say(`  open:    ${req.approve_url}`);
		say(`  digest:  ${req.digest_prefix}   (the approval page must show the same 8 characters)`);
		if (kind === "destroy") say("  the page asks you to type the environment name.");
		say(`  waiting up to ${opts.approvalTimeoutS}s for the decision…`);
		say("");
		const deadline = now() + opts.approvalTimeoutS * 1000;
		let status = "pending";
		while (now() < deadline) {
			const r = must("wait_for_job", await conn.call("wait_for_job", { approval_id: req.approval_id, timeout_s: 50 }));
			status = r.status;
			if (r.done) break;
			await pause((r.next_poll_s ?? 5) * 1000);
		}
		run.approvals.push({ kind, approval_id: req.approval_id, digest_prefix: req.digest_prefix, status });
		return status;
	};

	/** Plans (or plans a teardown of) the environment; returns the plan job id once it succeeded. */
	const planned = async (destroy) => {
		const label = destroy ? "destroy-plan" : "plan";
		const job = must(label, await conn.call("plan", { project_id: run.projectId, environment_id: run.environmentId, destroy, idempotency_key: `b3-${label}-${randomUUID()}` }));
		const status = await waitJob(job.job_id, 1800);
		if (status !== "SUCCESS") throw new PathStopped(label, `the plan ended ${status}`);
		const facts = must("get_plan_result", await conn.call("get_plan_result", { job_id: job.job_id }));
		step(label, true, `job ${job.job_id}: +${facts.adds ?? "?"} ~${facts.changes ?? "?"} -${facts.destroys ?? "?"}${facts.plan_sha256 ? `, digest ${String(facts.plan_sha256).slice(0, 8)}` : ""}`);
		return job.job_id;
	};

	/** Requests `tool`'s approval, waits for the person, and starts the job; returns its id. */
	const approvedJob = async (kind, tool, args) => {
		const first = must(tool, await conn.call(tool, { ...args, reason: `B3 agent-path run (${opts.cloud}): ${kind} the reviewed plan.` }));
		if (first.status === "consumed") throw new PathStopped(tool, "the first request came back consumed: something approved it without the person this run waits for");
		const decided = await awaitPerson(kind, first);
		if (decided !== "approved") throw new PathStopped(`${kind}-approval`, `the approval ended ${decided}`);
		step(`${kind}-approval`, true, `approval ${first.approval_id} approved by a person in the console`);
		const second = must(tool, await conn.call(tool, args));
		if (second.status !== "consumed" || !second.job_id) throw new PathStopped(tool, `after approval the request answered ${second.status} with no job`);
		return second.job_id;
	};

	try {
		const tools = await conn.listTools();
		const needed = ["validate_design", "create_project", "get_resource", "plan", "wait_for_job", "get_plan_result", "request_apply", "request_destroy", "list_resources"];
		const missing = needed.filter((t) => !tools.includes(t));
		if (missing.length > 0) throw new PathStopped("connect", `the token is not offered ${missing.join(", ")}: grant the scopes ${AGENT_PATH_SCOPES.join(" ")}`);
		step("connect", true, `${tools.length} tools offered`);

		const name = `b3-agent-${opts.cloud}-${new Date(now()).toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 4)}`;
		const design = goldenDesign({ name, region: opts.region, cloudIdentity: opts.cloudIdentity, instanceType: opts.instanceType });
		const valid = must("validate_design", await conn.call("validate_design", { design }));
		if (Array.isArray(valid.errors) && valid.errors.length > 0) throw new PathStopped("design", `validate_design found ${valid.errors.length} problem(s): ${JSON.stringify(valid.errors).slice(0, 600)}`);
		const created = must("design", await conn.call("create_project", { name, design, idempotency_key: `b3-design-${randomUUID()}` }));
		if (created.status !== "created" || !created.project_id) throw new PathStopped("design", `create_project answered ${created.status}: ${JSON.stringify(created.errors ?? []).slice(0, 600)}`);
		run.projectId = created.project_id;
		const project = must("get_resource", await conn.call("get_resource", { kind: "project", id: run.projectId }));
		run.environmentId = project.resource?.environment_id ?? null;
		if (!run.environmentId) throw new PathStopped("design", "the project read names no environment id, so nothing can be planned (#9246)");
		step("design", true, `project ${name} (${run.projectId}), environment ${run.environmentId}`);

		const planJob = await planned(false);
		run.cleanupNeeded = true; // from the deploy request on, something may exist in the cloud
		run.deployJobId = await approvedJob("apply", "request_apply", { plan_job_id: planJob });
		const deployed = await waitJob(run.deployJobId, opts.jobTimeoutS);
		if (deployed !== "SUCCESS") throw new PathStopped("deploy", `the deploy job ${run.deployJobId} ended ${deployed}`);
		step("deploy", true, `job ${run.deployJobId} SUCCESS`);

		const clusters = must("running-cluster", await conn.call("list_resources", { kind: "cluster", filter: { project_id: run.projectId } }));
		const cluster = (clusters.items ?? []).find((c) => c.project_id === run.projectId);
		const running = cluster && cluster.status === "ACTIVE" && cluster.cluster?.status === "ACTIVE";
		if (!running) throw new PathStopped("running-cluster", `no ACTIVE cluster for the project (${cluster ? `${cluster.status}/${cluster.cluster?.status}` : "none listed"})`);
		step("running-cluster", true, `${cluster.cluster?.name ?? cluster.name} ACTIVE, Kubernetes ${cluster.cluster?.version ?? "?"}`);

		await planned(true);
		run.destroyJobId = await approvedJob("destroy", "request_destroy", { project_id: run.projectId, environment_id: run.environmentId });
		const destroyed = await waitJob(run.destroyJobId, opts.jobTimeoutS);
		if (destroyed !== "SUCCESS") throw new PathStopped("destroy", `the destroy job ${run.destroyJobId} ended ${destroyed}`);
		const after = must("destroy", await conn.call("get_resource", { kind: "project", id: run.projectId }));
		const env = (after.resource?.environments ?? []).find((e) => e.id === run.environmentId);
		const envStatus = env?.status ?? after.resource?.status ?? "UNKNOWN";
		if (envStatus !== "DESTROYED") throw new PathStopped("destroy", `the destroy succeeded but the environment reads ${envStatus}`);
		run.cleanupNeeded = false;
		step("destroy", true, `job ${run.destroyJobId} SUCCESS; environment DESTROYED`);
	} catch (err) {
		if (!(err instanceof PathStopped)) throw err;
		run.stoppedAt = err.step;
		run.reason = err.message;
		step(err.step, false, err.message);
		if (run.cleanupNeeded && run.destroyJobId === null) await tryTeardown(conn, run, { say, waitJob, planned, approvedJob });
	}
	run.verdict = run.stoppedAt === null && run.approvals.length === 2 && run.approvals.every((a) => a.status === "approved") ? "pass" : "fail";
	return run;
}

/**
 * After a failure past the deploy request: request the destroy anyway, so a failed run does not
 * leave a cluster billing. It still needs the person's approval; if it cannot finish, the run says so.
 */
async function tryTeardown(conn, run, { say, waitJob, planned, approvedJob }) {
	say("");
	say("the run stopped after the deploy was requested — tearing down what may exist (this needs a second approval).");
	try {
		await planned(true);
		run.destroyJobId = await approvedJob("destroy", "request_destroy", { project_id: run.projectId, environment_id: run.environmentId });
		const status = await waitJob(run.destroyJobId, 3600);
		run.cleanupNeeded = status !== "SUCCESS";
		say(status === "SUCCESS" ? "teardown finished." : `teardown ended ${status}.`);
	} catch (err) {
		say(`teardown did not finish: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ── the record ────────────────────────────────────────────────────────────────────────────────────

/** The newest successful `Deploy Console` run's head on main, or null when gh cannot say. */
export function deployedSha() {
	const r = spawnSync("gh", ["run", "list", "--workflow", "deploy-console.yml", "--branch", "main", "--status", "success", "--limit", "1", "--json", "headSha", "--jq", ".[0].headSha"], { encoding: "utf8", cwd: REPO_ROOT });
	const sha = (r.stdout ?? "").trim();
	return r.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** A path that does not exist yet: `<base>.md`, else `<base>-2.md`, `<base>-3.md`, … */
function freeName(dir, base) {
	for (let n = 1; ; n++) {
		const stem = n === 1 ? base : `${base}-${n}`;
		if (!existsSync(join(dir, `${stem}.md`))) return stem;
	}
}

/** The record's front matter and body for `run`. Pure: the self-test checks it against the schema. */
export function renderRecord(run, { opts, date, buildSha, transcriptRef }) {
	const lines = [
		"---",
		"schemaVersion: 1",
		"predicate: B3",
		`cloud: ${opts.cloud}`,
		`date: "${date}"`,
		`buildSha: "${buildSha}"`,
		`verdict: ${run.verdict}`,
		`instrument: ${INSTRUMENT}`,
		"observer: agent",
		"path: agent",
		"substrate: real",
		`approvedBy: ${opts.approvedBy}`,
		"evidence:",
		`  - ${transcriptRef}`,
		`  - ${INSTRUMENT}`,
		"---",
		"",
		`# B3 agent path — ${opts.cloud} — ${date.slice(0, 10)}`,
		"",
		`An outside agent (\`${INSTRUMENT}\`, a fixed script, no model) drove the golden path through \`${opts.endpoint}\`. ` +
			(opts.approvedBy === "operator-on-instruction"
				? "Every apply and destroy was approved in the console by the operating Claude session, in the maintainer's signed-in console and on the maintainer's instruction (`approvedBy: operator-on-instruction`, as stated by the operator; the MCP surface does not say who decided)."
				: `Every apply and destroy was approved by a person in the console (\`approvedBy: ${opts.approvedBy}\`, as stated by the operator; the MCP surface does not say who decided).`),
		"",
		`- Design: one ${opts.instanceType} node in ${opts.region}, a network, nothing else.`,
		`- Project: \`${run.projectId ?? "not created"}\`, environment \`${run.environmentId ?? "none"}\`.`,
		`- Approvals: ${run.approvals.length === 0 ? "none requested" : run.approvals.map((a) => `${a.kind} \`${a.approval_id}\` (digest \`${a.digest_prefix}\`) → ${a.status}`).join("; ")}.`,
		`- Deploy job: \`${run.deployJobId ?? "none"}\`; destroy job: \`${run.destroyJobId ?? "none"}\`.`,
		"",
		"Steps, in order:",
		"",
		...run.steps.map((s, i) => `${i + 1}. ${s.ok ? "✓" : "✗"} **${s.step}** (${s.at}) — ${s.detail}`),
		"",
	];
	if (run.verdict !== "pass") lines.push(`**Verdict: fail** — stopped at \`${run.stoppedAt}\`: ${run.reason}`, "");
	if (run.cleanupNeeded) lines.push(`**Left standing:** the teardown did not finish. Destroy project \`${run.projectId}\` in the console; the orphan reaper (B9) also looks.`, "");
	lines.push(`Every tool call, with a summary of each answer, is in [\`${transcriptRef.split("/").pop()}\`](${transcriptRef.split("/").pop()}). Commit both files.`, "");
	return lines.join("\n");
}

/** Validates `text`'s front matter against the evidence schema; returns what is wrong. */
export function recordProblems(text) {
	const fm = parseFrontMatter(text);
	if (!fm.found) return ["no front matter"];
	if ("error" in fm) return [fm.error];
	const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
	return validateAgainstSchema(fm.data, schema);
}

/** Writes the record and transcript for `run`; returns the record's path. Refuses an invalid record. */
export function writeRecord(run, transcript, { opts, date, buildSha }) {
	mkdirSync(opts.outDir, { recursive: true });
	const stem = freeName(opts.outDir, `${date.slice(0, 10)}-${opts.cloud}-agent`);
	const transcriptPath = join(opts.outDir, `${stem}.transcript.json`);
	const transcriptRef = relative(REPO_ROOT, transcriptPath);
	const text = renderRecord(run, { opts, date, buildSha, transcriptRef });
	const problems = recordProblems(text);
	if (problems.length > 0) throw new Error(`the record would not validate against the schema: ${problems.join("; ")}`);
	writeFileSync(transcriptPath, `${JSON.stringify({ endpoint: opts.endpoint, cloud: opts.cloud, calls: transcript }, null, "\t")}\n`);
	const recordPath = join(opts.outDir, `${stem}.md`);
	writeFileSync(recordPath, text);
	return recordPath;
}

// ── main ──────────────────────────────────────────────────────────────────────────────────────────

/** The real run. */
async function main(opts) {
	const endpoint = mcpEndpoint(opts.url);
	opts.endpoint = endpoint;
	const production = new URL(endpoint).origin === DEFAULT_ORIGIN;
	const buildSha = opts.buildSha ?? (production ? deployedSha() : null);
	if (opts.record && buildSha === null) throw new UsageError("cannot tell which build is under test: pass --build-sha");

	let token;
	let renew = null;
	if (opts.login) {
		const signIn = () => login({
			resource: endpoint,
			log: (l) => console.log(l),
			client: { path: AGENT_PATH_CLIENT_PATH, scopes: AGENT_PATH_SCOPES, name: "Alethia agent-path run", refresh: true },
		});
		const session = await signIn();
		token = session.accessToken;
		renew = renewer(session.refresh, signIn, (l) => console.log(l));
	} else {
		token = process.env[opts.tokenEnv];
		if (!token) throw new UsageError(`no token: pass --login, or set ${opts.tokenEnv}`);
	}

	console.log(`B3 agent path · ${opts.cloud} · ${endpoint} · build ${buildSha ?? "(not recorded)"}`);
	const conn = new McpConnection(endpoint, token);
	conn.renew = renew;
	const date = new Date().toISOString().replace(/\.\d+Z$/, "Z");
	const run = await runPath(conn, opts);
	console.log(`\nverdict: ${run.verdict}${run.reason ? ` — ${run.reason}` : ""}`);
	if (run.cleanupNeeded) console.log(`\n!! LEFT STANDING: project ${run.projectId} may still hold cloud resources. Destroy it in the console.`);
	if (opts.record) console.log(`record: ${relative(REPO_ROOT, writeRecord(run, conn.transcript, { opts, date, buildSha }))}`);
	process.exitCode = run.verdict === "pass" ? 0 : 1;
}

// ── self-test ─────────────────────────────────────────────────────────────────────────────────────

/**
 * A fake console: the MCP tools the path calls, over real HTTP on 127.0.0.1, with jobs that finish
 * after one poll. `decide` plays the person: what each approval ends as ("approved", "rejected").
 */
function fakeConsole({ decide, token, sse = false }) {
	const state = { jobs: new Map(), approvals: new Map(), env: "DRAFT", cluster: null, deployQueued: 0, destroyQueued: 0 };
	const id = (p) => `${p}-${randomUUID().slice(0, 8)}`;
	const job = (type) => { const j = id(type.toLowerCase()); state.jobs.set(j, { type, polls: 0 }); return j; };
	const request = (kind, key) => {
		const existing = [...state.approvals.values()].find((a) => a.key === key);
		if (existing && existing.status === "approved") {
			existing.status = "consumed";
			existing.job = job(kind === "apply" ? "DEPLOY" : "DESTROY");
			if (kind === "apply") state.deployQueued++; else state.destroyQueued++;
			return { approval_id: existing.id, status: "consumed", approve_url: existing.url, digest_prefix: "abcd1234", expires_at: "2099-01-01T00:00:00Z", job_id: existing.job };
		}
		const a = { id: id("appr"), key, kind, status: "pending", polls: 0, url: `https://console.example/approvals/${randomUUID()}` };
		state.approvals.set(a.id, a);
		return { approval_id: a.id, status: "pending", approve_url: a.url, digest_prefix: "abcd1234", expires_at: "2099-01-01T00:00:00Z", job_id: null };
	};
	const tools = {
		validate_design: () => ({ errors: [] }),
		create_project: () => ({ status: "created", project_id: "proj-1", revision: 0, errors: [] }),
		get_resource: () => ({ kind: "project", resource: { id: "proj-1", status: state.env, environment_id: "env-1", environments: [{ id: "env-1", name: "development", stage: "development", status: state.env, is_default: true }] } }),
		plan: () => ({ job_id: job("PLAN") }),
		get_plan_result: () => ({ adds: 7, changes: 0, destroys: 0, digest_prefix: "abcd1234" }),
		request_apply: (a) => request("apply", a.plan_job_id),
		request_destroy: (a) => request("destroy", a.environment_id),
		list_resources: () => ({ kind: "cluster", items: state.cluster ? [state.cluster] : [], truncated: false }),
		wait_for_job: (a) => {
			if (a.approval_id) {
				const ap = state.approvals.get(a.approval_id);
				ap.polls++;
				if (ap.polls >= 2) ap.status = decide(ap.kind);
				return { subject: "approval", status: ap.status, stage: null, done: ap.status !== "pending", job_id: null, next_poll_s: ap.status === "pending" ? 1 : null };
			}
			const j = state.jobs.get(a.job_id);
			j.polls++;
			const done = j.polls >= 2;
			if (done && j.type === "DEPLOY") { state.env = "ACTIVE"; state.cluster = { id: "c1", project_id: "proj-1", name: "b3", status: "ACTIVE", cluster: { name: "b3-cluster", status: "ACTIVE", version: "1.35" } }; }
			if (done && j.type === "DESTROY") { state.env = "DESTROYED"; state.cluster = null; }
			return { subject: "job", status: done ? "SUCCESS" : "RUNNING", stage: null, done, job_id: a.job_id, next_poll_s: done ? null : 1 };
		},
	};
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => { body += c; });
		req.on("end", () => {
			if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
			const msg = JSON.parse(body);
			let result;
			if (msg.method === "tools/list") result = { tools: [...Object.keys(tools), "get_job_logs"].map((name) => ({ name })) };
			else result = { structuredContent: tools[msg.params.name](msg.params.arguments ?? {}) };
			const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
			if (sse) { res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${payload}\n\n`); return; }
			res.writeHead(200, { "content-type": "application/json" }).end(payload);
		});
	});
	return { server, state };
}

/** The self-test: the whole path against the fake, a rejected approval, and the record's validity. */
async function selfTest() {
	let failures = 0;
	const ok = (name, cond, detail = "") => {
		console.log(`${cond ? "ok  " : "FAIL"} ${name}${!cond && detail ? ` — ${detail}` : ""}`);
		if (!cond) failures++;
	};
	const token = `secret-${randomUUID()}`;
	const scenario = async ({ decide, sse }) => {
		const { server, state } = fakeConsole({ decide, token, sse });
		await new Promise((r) => server.listen(0, "127.0.0.1", r));
		const endpoint = `http://127.0.0.1:${server.address().port}/api/mcp`;
		const opts = { ...parseArgs(["--cloud", "hetzner", "--cloud-identity", "ci-1", "--approved-by", "maintainer", "--build-sha", "a".repeat(40)]), endpoint, approvalTimeoutS: 60 };
		const conn = new McpConnection(endpoint, token);
		const run = await runPath(conn, opts, { say: () => {}, pause: async () => {} });
		server.close();
		return { run, conn, state, opts };
	};

	const pass = await scenario({ decide: () => "approved", sse: false });
	ok("a person approving both requests ends in pass", pass.run.verdict === "pass", JSON.stringify(pass.run.steps));
	ok("…through every golden-path step, in order", pass.run.steps.map((s) => s.step).join(",") === "connect,design,plan,apply-approval,deploy,running-cluster,destroy-plan,destroy-approval,destroy", pass.run.steps.map((s) => s.step).join(","));
	ok("…queuing exactly one deploy and one destroy", pass.state.deployQueued === 1 && pass.state.destroyQueued === 1);

	const sse = await scenario({ decide: () => "approved", sse: true });
	ok("an SSE-framed server answers the same", sse.run.verdict === "pass", sse.run.reason ?? "");

	// A dropped connection and a gateway 503 are retried; the third attempt's answer is the result.
	{
		let calls = 0;
		const flaky = async () => {
			calls++;
			if (calls === 1) throw new TypeError("fetch failed");
			if (calls === 2) return new Response("bad gateway", { status: 503 });
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "plan" }] } }), { headers: { "content-type": "application/json" } });
		};
		const conn = new McpConnection("http://127.0.0.1:9/api/mcp", token, flaky, async () => {});
		const tools = await conn.listTools().catch((e) => e);
		ok("a dropped connection and a 503 are retried until the server answers", Array.isArray(tools) && tools[0] === "plan" && calls === 3, String(tools));
		let dead = 0;
		const down = new McpConnection("http://127.0.0.1:9/api/mcp", token, async () => { dead++; throw new TypeError("fetch failed"); }, async () => {});
		const err = await down.listTools().then(() => null, (e) => e);
		ok("…and a server that never answers still fails, after the last attempt", err instanceof TypeError && dead === 5, `${dead} attempts`);
	}

	// An expired bearer is renewed once and the call repeated with the new token.
	{
		const seen = [];
		const fetchImpl = async (_url, init) => {
			seen.push(init.headers.authorization);
			const body = seen.length === 1
				? { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "token expired" } }
				: { jsonrpc: "2.0", id: 2, result: { structuredContent: { ok: 1 } } };
			return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
		};
		const conn = new McpConnection("http://127.0.0.1:9/api/mcp", "old", fetchImpl, async () => {});
		conn.renew = async () => "new";
		const r = await conn.call("list_resources", {});
		ok("an expired token is renewed and the call repeated with the new one", r.ok && seen.join(",") === "Bearer old,Bearer new", seen.join(","));
	}

	// Renewal refreshes without a browser; a refused refresh falls back to one browser sign-in, whose
	// own refresh token then serves the next renewal.
	{
		const calls = [];
		const refreshed = renewer(async () => { calls.push("refresh"); return "via-refresh"; }, async () => { calls.push("browser"); return { accessToken: "x", refresh: null }; });
		const first = await refreshed();
		ok("a renewal uses the refresh grant and opens no browser", first === "via-refresh" && calls.join(",") === "refresh", calls.join(","));

		calls.length = 0;
		const refused = renewer(
			async () => { calls.push("refresh-1"); throw new Error("invalid_grant"); },
			async () => { calls.push("browser"); return { accessToken: "via-browser", refresh: async () => { calls.push("refresh-2"); return "via-refresh-2"; } }; },
		);
		const fallback = await refused();
		const next = await refused();
		ok("a refused refresh falls back to signing in again in the browser", fallback === "via-browser", fallback);
		ok("…and the next renewal refreshes through that sign-in's token", next === "via-refresh-2" && calls.join(",") === "refresh-1,browser,refresh-2", calls.join(","));

		calls.length = 0;
		const none = renewer(null, async () => { calls.push("browser"); return { accessToken: "via-browser", refresh: null }; });
		ok("with no refresh token, renewing signs in again", (await none()) === "via-browser" && calls.join(",") === "browser", calls.join(","));
	}

	const rejected = await scenario({ decide: () => "rejected", sse: false });
	ok("a rejected apply ends in fail at the approval", rejected.run.verdict === "fail" && rejected.run.stoppedAt === "apply-approval", `${rejected.run.verdict} ${rejected.run.stoppedAt}`);
	ok("…with zero deploys queued", rejected.state.deployQueued === 0);

	const destroyRejected = await scenario({ decide: (kind) => (kind === "apply" ? "approved" : "rejected"), sse: false });
	ok("a rejected destroy is a fail that says something is left standing", destroyRejected.run.verdict === "fail" && destroyRejected.run.cleanupNeeded === true, JSON.stringify({ v: destroyRejected.run.verdict, c: destroyRejected.run.cleanupNeeded }));

	const dir = mkdtempSync(join(tmpdir(), "b3-agent-path-"));
	try {
		const date = "2026-12-10T10:00:00Z";
		for (const [label, s] of [["pass", pass], ["fail", rejected]]) {
			const path = writeRecord(s.run, s.conn.transcript, { opts: { ...s.opts, outDir: dir }, date, buildSha: "a".repeat(40) });
			const text = readFileSync(path, "utf8");
			ok(`the ${label} record validates against docs/beta/evidence-schema.json`, recordProblems(text).length === 0, recordProblems(text).join("; "));
			ok(`the ${label} record says verdict ${label}`, text.includes(`verdict: ${label}\n`));
			const transcript = readFileSync(path.replace(/\.md$/, ".transcript.json"), "utf8");
			ok(`the ${label} record and transcript carry no token`, !text.includes(token) && !transcript.includes(token));
		}
		ok("a second record on the same day does not overwrite the first", existsSync(join(dir, "2026-12-10-hetzner-agent.md")) && existsSync(join(dir, "2026-12-10-hetzner-agent-2.md")));
		const hetznerStub = renderRecord(pass.run, { opts: pass.opts, date, buildSha: "a".repeat(40), transcriptRef: "x.json" }).replace("substrate: real", "substrate: stub");
		ok("the schema it validates against refuses a hetzner pass on a stub (decision M35), so the check is live", recordProblems(hetznerStub).length > 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	ok("http off loopback is refused", (() => { try { mcpEndpoint("http://example.com"); return false; } catch { return true; } })());
	ok("--approved-by agent is refused", (() => { try { parseArgs(["--cloud", "azure", "--cloud-identity", "x", "--approved-by", "agent"]); return false; } catch { return true; } })());
	console.log(failures === 0 ? "\nself-test: all passed" : `\nself-test: ${failures} failed`);
	process.exitCode = failures === 0 ? 0 : 1;
}

const executedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (executedDirectly) {
	try {
		const opts = parseArgs(process.argv.slice(2));
		await (opts.selfTest ? selfTest() : main(opts));
	} catch (err) {
		if (err instanceof UsageError) {
			console.error(`b3-agent-path: ${err.message}`);
			process.exitCode = 2;
		} else {
			console.error(`b3-agent-path: ${err instanceof Error ? err.message : String(err)}`);
			process.exitCode = 1;
		}
	}
}
