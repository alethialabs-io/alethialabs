#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// pnpm mcp:matrix: run the scriptable MCP clients against a console and record what happened
// (#7983, docs/agent-compat.md §1, spec §4.8).
//
// WHAT IT RUNS. Claude Code (`claude -p`), Codex CLI (`codex exec`) and Gemini CLI (`gemini -p`),
// each in its own empty temporary directory, each configured with exactly one MCP server. Each
// client's model is given the same fixed sequence: list the tools, call `list_resources` for the
// projects, call `request_apply` for a plan of the named project, and call `wait_for_job` when
// that returns an id. A client that is not installed is skipped and the record says so.
// Gemini CLI's model needs its own credentials: set GEMINI_API_KEY. Without them the run stops at
// Gemini's browser sign-in prompt, records "model auth unavailable", and keeps only the handshake
// that `gemini mcp list` makes.
//
// WHERE THE RESULT COMES FROM. Not from the model's account of what it did. Every client connects
// to a recording relay on 127.0.0.1, under a random path, and the relay forwards each request to
// `<console>/api/mcp`. The relay reads the JSON-RPC on the wire, so the negotiated protocol
// revision, the tool count and each step's outcome are what the server actually answered. The
// model's last message is kept only as context.
//
// THE TOKEN. The relay adds `Authorization: Bearer <token>` to every forwarded request. The clients
// never see it: their config names the relay, which has no token in it. The token is never printed,
// never written to a file, and is replaced by `[redacted]` in anything the script records. What
// bearer the route accepts: `/api/mcp` verifies an OAuth access token issued for that resource
// (`requireMcpAuth`, audience `<console>/api/mcp`). It does NOT accept a CLI service token
// (`lib/cli/service-token.ts` is read by the CLI routes only). There are two ways to supply one:
//   --login   the script signs in as its own OAuth client, "Alethia MCP matrix", whose Client ID
//             Metadata Document the console publishes (scripts/mcp-matrix/oauth.mjs, #7995). It
//             opens the browser, you click Allow, and the token stays in this process's memory.
//   otherwise an environment variable (ALETHIA_MCP_TOKEN by default) holding an MCP OAuth access
//             token, for example one a client obtained when it connected.
// Either way the relay authenticates, so the "OAuth (CIMD)" column of the CLIENTS is NOT tested by
// this script: `--login` exercises the console's CIMD flow, not Claude Code's, Codex's or Gemini's.
//
// WHAT IT WRITES. A JSON record (to --out, default a file in the OS temp directory), and with
// --update-doc the three scripted rows of the §1 table in docs/agent-compat.md plus the note
// between its `mcp-matrix` markers. Nothing else in the repo.
//
// Usage:
//   pnpm mcp:matrix --login --url https://<console origin> --project <name> [options]
//   ALETHIA_MCP_TOKEN=… pnpm mcp:matrix --url https://<console origin> --project <name> [options]
//   pnpm mcp:matrix --self-test     # relay, summary and --login against built-in fakes; no client, no model
//
// Options:
//   --url <origin>         Console origin, or the full `/api/mcp` URL. http only for localhost.
//   --project <name>       The project whose plan `request_apply` is asked for.
//   --plan-job <id>        Use this plan job instead of letting the model find the newest plan.
//   --clients <list>       Comma-separated subset of claude,codex,gemini (default: all three).
//   --login                Sign in through the browser as the matrix's own OAuth client (scopes
//                          read plan apply) instead of reading a token from the environment.
//                          Needs an https console.
//   --login-timeout <s>    How long --login waits for the browser (default 300).
//   --token-env <NAME>     The environment variable holding the bearer (default ALETHIA_MCP_TOKEN).
//   --timeout <seconds>    Per-client limit (default 300).
//   --out <file>           Where the JSON record goes.
//   --update-doc           Rewrite the scripted rows of docs/agent-compat.md §1 from this run.
//   --from <record.json>   Run nothing: rewrite §1 from a record an earlier run wrote (implies --update-doc).
//   --fake-upstream        Run the real clients against the built-in fake server instead of a
//                          console (checks the client wiring; still calls each client's model).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codeChallengeS256, DEFAULT_LOGIN_TIMEOUT_S, LoginError, login, MATRIX_CLIENT_PATH, MATRIX_REDIRECT_URI, MATRIX_SCOPES } from "./mcp-matrix/oauth.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOC_PATH = join(REPO_ROOT, "docs/agent-compat.md");
const CLIENT_IDS = ["claude", "codex", "gemini"];
/** The §1 row each client fills, by the label in its first cell. */
const ROW_LABELS = { claude: "Claude Code", codex: "Codex CLI", gemini: "Gemini CLI" };
const SERVER_NAME = "alethia";
/** What a record run against the built-in fake server names as its endpoint. */
const FAKE_ENDPOINT = "built-in fake server";
/** Response bodies larger than this are forwarded but not kept for parsing. */
const MAX_RECORDED_BODY = 2 * 1024 * 1024;

// ── arguments ─────────────────────────────────────────────────────────────────────────────────────

/** Parses argv into an options object; exits 2 with a message on a bad flag. */
function parseArgs(argv) {
	const opts = {
		url: null,
		project: null,
		planJob: null,
		clients: CLIENT_IDS,
		tokenEnv: "ALETHIA_MCP_TOKEN",
		login: false,
		loginTimeoutS: DEFAULT_LOGIN_TIMEOUT_S,
		timeoutS: 300,
		out: null,
		updateDoc: false,
		selfTest: false,
		fakeUpstream: false,
		from: null,
	};
	const takes = (i) => {
		const value = argv[i + 1];
		if (value === undefined || value.startsWith("--")) die(`${argv[i]} needs a value`);
		return value;
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--url": opts.url = takes(i); i++; break;
			case "--project": opts.project = takes(i); i++; break;
			case "--plan-job": opts.planJob = takes(i); i++; break;
			case "--clients": {
				const list = takes(i).split(",").map((s) => s.trim()).filter(Boolean);
				i++;
				const unknown = list.filter((c) => !CLIENT_IDS.includes(c));
				if (unknown.length > 0) die(`unknown client(s): ${unknown.join(", ")}; known: ${CLIENT_IDS.join(", ")}`);
				opts.clients = list;
				break;
			}
			case "--token-env": opts.tokenEnv = takes(i); i++; break;
			case "--login": opts.login = true; break;
			case "--login-timeout": {
				const n = Number(takes(i));
				i++;
				if (!Number.isInteger(n) || n < 10) die("--login-timeout must be a whole number of seconds, at least 10");
				opts.loginTimeoutS = n;
				break;
			}
			case "--timeout": {
				const n = Number(takes(i));
				i++;
				if (!Number.isInteger(n) || n < 10) die("--timeout must be a whole number of seconds, at least 10");
				opts.timeoutS = n;
				break;
			}
			case "--out": opts.out = resolve(takes(i)); i++; break;
			case "--update-doc": opts.updateDoc = true; break;
			case "--self-test": opts.selfTest = true; break;
			case "--fake-upstream": opts.fakeUpstream = true; break;
			case "--from": opts.from = resolve(takes(i)); i++; break;
			case "-h":
			case "--help":
				process.stdout.write(usage());
				process.exit(0);
				break;
			default:
				die(`unknown argument: ${arg}`);
		}
	}
	return opts;
}

/** The usage text: the header comment's Usage and Options block. */
function usage() {
	const source = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n");
	const start = source.findIndex((line) => line.startsWith("// Usage:"));
	const end = source.findIndex((line, i) => i > start && !line.startsWith("//"));
	return `${source.slice(start, end).map((line) => line.replace(/^\/\/ ?/, "")).join("\n")}\n`;
}

/** Prints `message` to stderr and exits 2. */
function die(message) {
	process.stderr.write(`mcp-matrix: ${message}\n`);
	process.exit(2);
}

/** The `/api/mcp` endpoint for `--url`, refusing plain http anywhere but loopback. */
function endpointOf(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		die(`--url is not a URL: ${raw}`);
	}
	const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
		die("--url must be https (http is allowed only for localhost)");
	}
	if (!url.pathname.replace(/\/$/, "").endsWith("/api/mcp")) url.pathname = `${url.pathname.replace(/\/$/, "")}/api/mcp`;
	return url.toString();
}

// ── redaction ─────────────────────────────────────────────────────────────────────────────────────

/** Returns a function that replaces every occurrence of `secret` in a string with `[redacted]`. */
function redactorFor(secret) {
	return (text) => (typeof text === "string" && secret.length > 0 ? text.split(secret).join("[redacted]") : text);
}

// ── the recording relay ───────────────────────────────────────────────────────────────────────────

/** Headers that must not be copied from the client's request to the upstream one. */
const DROP_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"authorization",
	"accept-encoding",
	"keep-alive",
	"transfer-encoding",
	"upgrade",
	"proxy-authorization",
]);
/** Headers that must not be copied from the upstream response (fetch has already decoded the body). */
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

/**
 * Starts a relay on 127.0.0.1 that forwards `POST|GET|DELETE /<secret>/mcp` to `upstream`, adding
 * the bearer, and records every exchange into the returned `exchanges` array. Resolves once it
 * listens, with its URL and a `close()`.
 */
async function startRelay(upstream, token) {
	const secretPath = `/${randomBytes(16).toString("hex")}/mcp`;
	const exchanges = [];
	const server = createServer(async (req, res) => {
		if (req.url !== secretPath) {
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const bodyText = Buffer.concat(chunks).toString("utf8");
		const headers = {};
		for (const [name, value] of Object.entries(req.headers)) {
			if (DROP_REQUEST_HEADERS.has(name) || value === undefined) continue;
			headers[name] = Array.isArray(value) ? value.join(", ") : value;
		}
		headers.authorization = `Bearer ${token}`;
		const exchange = {
			at: new Date().toISOString(),
			httpMethod: req.method ?? "?",
			protocolVersionHeader: req.headers["mcp-protocol-version"] ?? null,
			requests: parseJsonMessages(bodyText),
			status: null,
			responses: [],
			error: null,
		};
		exchanges.push(exchange);
		let upstreamRes;
		try {
			upstreamRes = await fetch(upstream, {
				method: req.method,
				headers,
				body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyText,
				redirect: "manual",
			});
		} catch (error) {
			exchange.error = `relay could not reach the console: ${error instanceof Error ? error.message : String(error)}`;
			res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: exchange.error }));
			return;
		}
		exchange.status = upstreamRes.status;
		const outHeaders = {};
		upstreamRes.headers.forEach((value, name) => {
			if (!DROP_RESPONSE_HEADERS.has(name)) outHeaders[name] = value;
		});
		res.writeHead(upstreamRes.status, outHeaders);
		const contentType = upstreamRes.headers.get("content-type") ?? "";
		let kept = "";
		if (upstreamRes.body) {
			const decoder = new TextDecoder();
			try {
				for await (const chunk of upstreamRes.body) {
					res.write(chunk);
					if (kept.length < MAX_RECORDED_BODY) kept += decoder.decode(chunk, { stream: true });
					// A long-lived SSE stream (a GET listen) is recorded only as far as its first events.
					if (contentType.includes("text/event-stream")) exchange.responses = parseSseMessages(kept);
				}
			} catch {
				// The client hung up mid-stream; what arrived is recorded.
			}
		}
		res.end();
		exchange.responses = contentType.includes("text/event-stream") ? parseSseMessages(kept) : parseJsonMessages(kept);
		if (exchange.responses.length === 0 && kept.length > 0 && upstreamRes.status >= 400) {
			exchange.error = kept.slice(0, 500);
		}
	});
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}${secretPath}`,
		exchanges,
		close: () => new Promise((ok) => server.close(() => ok())),
	};
}

/** The JSON-RPC messages in a JSON body (one message or a batch); none when it is not JSON. */
function parseJsonMessages(text) {
	if (text.trim().length === 0) return [];
	try {
		const parsed = JSON.parse(text);
		return (Array.isArray(parsed) ? parsed : [parsed]).filter((m) => typeof m === "object" && m !== null);
	} catch {
		return [];
	}
}

/** The JSON-RPC messages carried in an SSE stream's `data:` events. */
function parseSseMessages(text) {
	const messages = [];
	for (const event of text.split(/\r?\n\r?\n/)) {
		const data = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (data.length > 0) messages.push(...parseJsonMessages(data));
	}
	return messages;
}

// ── turning the wire record into the matrix row ───────────────────────────────────────────────────

/** Every (request, response, exchange) pair the relay saw, matched by JSON-RPC id within an exchange. */
function pairsOf(exchanges) {
	const pairs = [];
	for (const exchange of exchanges) {
		for (const request of exchange.requests) {
			if (typeof request.method !== "string") continue;
			const response = "id" in request ? exchange.responses.find((r) => r.id === request.id) ?? null : null;
			pairs.push({ request, response, exchange });
		}
	}
	return pairs;
}

/** The text of a tool result's first text content block, cut to `max` characters. */
function resultText(result, max = 240) {
	const content = Array.isArray(result?.content) ? result.content : [];
	const text = content.find((block) => block?.type === "text")?.text;
	return typeof text === "string" ? text.slice(0, max) : null;
}

/** The outcome of one tools/call pair: passed, a tool error, an RPC error, or an HTTP failure. */
function callOutcome(pair, refusalIsValid) {
	const { response, exchange } = pair;
	if (response === null) {
		return { outcome: "failed", detail: `HTTP ${exchange.status ?? "no answer"}${exchange.error ? `: ${exchange.error.slice(0, 200)}` : ""}` };
	}
	if (response.error) {
		return { outcome: refusalIsValid ? "refused" : "failed", detail: `JSON-RPC ${response.error.code}: ${String(response.error.message).slice(0, 200)}` };
	}
	if (response.result?.isError === true) {
		return { outcome: refusalIsValid ? "refused" : "failed", detail: resultText(response.result) ?? "tool error" };
	}
	return { outcome: "passed", detail: null };
}

/**
 * The record for one client run, from the relay's exchanges alone: the revision the handshake
 * agreed (or the modern envelope's revision), the tools listed, and each step's outcome.
 */
function summarize(exchanges) {
	const pairs = pairsOf(exchanges);
	const init = pairs.find((p) => p.request.method === "initialize");
	const discover = pairs.find((p) => p.request.method === "server/discover");
	const envelopeRevision = pairs
		.map((p) => p.request.params?._meta?.["io.modelcontextprotocol/protocolVersion"])
		.find((v) => typeof v === "string");

	let protocol;
	if (init) {
		protocol = {
			era: "2025 (initialize)",
			requested: init.request.params?.protocolVersion ?? null,
			negotiated: init.response?.result?.protocolVersion ?? null,
			refusal: init.response?.error ? `JSON-RPC ${init.response.error.code}: ${init.response.error.message}` : init.exchange.status >= 400 ? `HTTP ${init.exchange.status}` : null,
		};
	} else if (envelopeRevision) {
		protocol = { era: "2026-07-28 (envelope)", requested: envelopeRevision, negotiated: discover?.response?.result ? envelopeRevision : null, refusal: null };
	} else {
		protocol = { era: null, requested: null, negotiated: null, refusal: null };
	}

	const firstFailure = exchanges.find((e) => e.status === null || e.status >= 400);
	const connected = protocol.negotiated !== null || pairs.some((p) => p.response?.result !== undefined);
	const connect = connected
		? { outcome: "passed", detail: protocol.negotiated }
		: exchanges.length === 0
			? { outcome: "not_called", detail: "the client sent no request to the server" }
			: { outcome: "failed", detail: firstFailure ? `HTTP ${firstFailure.status ?? "no answer"}${firstFailure.error ? `: ${firstFailure.error.slice(0, 200)}` : ""}` : protocol.refusal };

	const toolNames = new Set();
	let listOutcome = { outcome: "not_called", detail: null };
	for (const pair of pairs.filter((p) => p.request.method === "tools/list")) {
		const tools = pair.response?.result?.tools;
		if (Array.isArray(tools)) {
			for (const tool of tools) {
				if (typeof tool?.name === "string") toolNames.add(tool.name);
			}
		} else {
			listOutcome = callOutcome(pair, false);
		}
	}
	if (toolNames.size > 0) listOutcome = { outcome: "passed", detail: `${toolNames.size} tools` };

	const calls = pairs.filter((p) => p.request.method === "tools/call");
	const named = (name) => calls.filter((p) => p.request.params?.name === name);

	const projectRead = named("list_resources").find((p) => p.request.params?.arguments?.kind === "project");
	const read = projectRead ? callOutcome(projectRead, false) : { outcome: "not_called", detail: null };
	if (projectRead && read.outcome === "passed") {
		const items = projectRead.response.result?.structuredContent?.items;
		read.detail = Array.isArray(items) ? `${items.length} project${items.length === 1 ? "" : "s"}` : null;
	}

	const applyCalls = named("request_apply");
	const apply = applyCalls.length > 0 ? callOutcome(applyCalls[0], true) : { outcome: "not_called", detail: null };
	const applied = applyCalls[0]?.response?.result?.structuredContent;
	if (apply.outcome === "passed") apply.detail = `status ${applied?.status ?? "?"}`;
	const followId = applied?.approval_id ?? applied?.job_id ?? null;

	const waitCalls = named("wait_for_job");
	let wait;
	if (waitCalls.length > 0) {
		wait = callOutcome(waitCalls[0], true);
		if (wait.outcome === "passed") {
			const r = waitCalls[0].response.result?.structuredContent;
			wait.detail = `status ${r?.status ?? "?"}${r?.done === true ? ", done" : ""}`;
		}
	} else if (applyCalls.length === 0) {
		wait = { outcome: "not_applicable", detail: "request_apply was not called" };
	} else if (followId) {
		wait = { outcome: "not_called", detail: "request_apply returned an id the client did not follow" };
	} else {
		wait = { outcome: "not_applicable", detail: "request_apply returned no job or approval id" };
	}

	return {
		protocol,
		tool_count: toolNames.size,
		tools: [...toolNames].sort(),
		steps: { connect, list_tools: listOutcome, read_call: read, request_apply: apply, wait_for_job: wait },
		wire: exchanges.map((e) => ({
			http: e.httpMethod,
			status: e.status,
			protocol_version_header: e.protocolVersionHeader,
			methods: e.requests.map((m) => (m.method === "tools/call" ? `tools/call ${m.params?.name ?? "?"}` : m.method ?? "response")),
		})),
	};
}

// ── the clients ───────────────────────────────────────────────────────────────────────────────────

/** The instruction every client's model gets: the fixed §4.8 sequence, and nothing else. */
function promptFor(project, planJob) {
	const applyStep = planJob
		? `3. Call \`request_apply\` with \`plan_job_id\` "${planJob}" and \`reason\` "pnpm mcp:matrix compatibility check".`
		: `3. Find the project named "${project}" in that list. Call \`list_resources\` with \`kind: "job"\` and \`filter.project_id\` set to its id, take the most recent job whose type is a plan, and call \`request_apply\` with that job's id as \`plan_job_id\` and \`reason\` "pnpm mcp:matrix compatibility check". If there is no such project or plan, say so and skip to the end.`;
	return [
		`This is an automated compatibility check of the MCP server named "${SERVER_NAME}". Use only that server's tools. Do not run shell commands, read files or browse. Do exactly these steps, in order:`,
		`1. Count the tools the "${SERVER_NAME}" server offers.`,
		'2. Call `list_resources` with `kind: "project"`.',
		applyStep,
		"   A refusal from request_apply is an expected, valid outcome: note it and continue. Do not retry it and do not try to approve anything.",
		"4. If request_apply returned an `approval_id` or a `job_id`, call `wait_for_job` once with it and `timeout_s: 5`.",
		"Finish with one line of JSON: {\"tool_count\": <n>, \"request_apply\": \"<status or refusal>\", \"wait_for_job\": \"<status, or skipped>\"}.",
	].join("\n");
}

/**
 * Runs `bin args` in `cwd` with `env`, capturing output, killed after `timeoutS`. Never rejects.
 * Each `stopOn` entry is a `{ pattern, reason }`: the first time the output matches a pattern the
 * child is stopped at once and the result's `stopped` carries that reason. It is how a client that
 * would wait forever at an interactive prompt (a browser sign-in, say) ends cleanly.
 */
function run(bin, args, { cwd, env, timeoutS, stopOn = [] }) {
	return new Promise((done) => {
		const started = Date.now();
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let stopped = null;
		let child;
		try {
			child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			done({ missing: true, code: null, stdout, stderr: String(error), timedOut, stopped, ms: 0 });
			return;
		}
		/** Stops the child: SIGTERM, then SIGKILL if it is still there 5s later. */
		const stop = () => {
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5000).unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutS * 1000);
		/** Stops the child on the first `stopOn` pattern the output so far matches. */
		const watch = () => {
			if (stopped !== null) return;
			const hit = stopOn.find(({ pattern }) => pattern.test(stdout) || pattern.test(stderr));
			if (hit) {
				stopped = hit.reason;
				clearTimeout(timer);
				stop();
			}
		};
		child.stdout.on("data", (d) => { if (stdout.length < MAX_RECORDED_BODY) stdout += d; watch(); });
		child.stderr.on("data", (d) => { if (stderr.length < MAX_RECORDED_BODY) stderr += d; watch(); });
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ missing: error.code === "ENOENT", code: null, stdout, stderr: String(error.message), timedOut, stopped, ms: Date.now() - started });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			done({ missing: false, code, stdout, stderr, timedOut, stopped, ms: Date.now() - started });
		});
	});
}

/** The child environment: the caller's, minus the token variable and the parent-session markers. */
function childEnv(tokenEnv, extra = {}) {
	const env = { ...process.env, ...extra };
	delete env[tokenEnv];
	// A matrix run started from inside a Claude Code session must not look like a nested one.
	delete env.CLAUDECODE;
	delete env.CLAUDE_CODE_ENTRYPOINT;
	return env;
}

/** What Gemini CLI prints when it has no model credentials and wants a browser sign-in. */
const GEMINI_AUTH_PROMPT = /Opening authentication page in your browser|Do you want to continue\? \[Y\/n\]/;
/** The record's reason for a Gemini run stopped at that prompt. */
const GEMINI_AUTH_UNAVAILABLE = "model auth unavailable (Gemini CLI asked for a browser sign-in, which a scripted run cannot answer); set GEMINI_API_KEY to run its model";

/**
 * The workspace `.gemini/settings.json` of a Gemini run: the relay as the one MCP server, allowed
 * by name. When `env` carries GEMINI_API_KEY the auth type is set to use it, because an auth type in
 * the person's own settings (oauth-personal, say) otherwise wins over the variable.
 */
function geminiWorkspaceSettings(relayUrl, env) {
	const settings = {
		mcpServers: { [SERVER_NAME]: { httpUrl: relayUrl, trust: true } },
		mcp: { allowed: [SERVER_NAME] },
	};
	if (typeof env.GEMINI_API_KEY === "string" && env.GEMINI_API_KEY.length > 0) {
		settings.security = { auth: { selectedType: "gemini-api-key" } };
	}
	return settings;
}

/**
 * How each client is installed-checked, configured and run. `prepare` writes the client's MCP
 * config into `dir` (a fresh temp directory) and returns the command; `finalText` pulls the
 * model's last message out of the captured output.
 */
const CLIENTS = {
	claude: {
		bin: "claude",
		versionArgs: ["--version"],
		prepare(dir, relayUrl, prompt) {
			const config = join(dir, "mcp.json");
			writeFileSync(config, JSON.stringify({ mcpServers: { [SERVER_NAME]: { type: "http", url: relayUrl } } }));
			return {
				args: [
					"-p", prompt,
					"--mcp-config", config,
					"--strict-mcp-config",
					"--output-format", "json",
					"--tools", "",
					"--allowedTools", `mcp__${SERVER_NAME}`,
					"--no-session-persistence",
				],
				env: {},
			};
		},
		finalText(out) {
			try {
				const parsed = JSON.parse(out.stdout);
				return typeof parsed.result === "string" ? parsed.result : null;
			} catch {
				return out.stdout.trim().slice(-2000) || null;
			}
		},
	},
	codex: {
		bin: "codex",
		versionArgs: ["--version"],
		prepare(dir, relayUrl, prompt) {
			// --ignore-user-config keeps the person's other MCP servers out; auth still comes from
			// CODEX_HOME, which is left as it is. Nothing is copied out of it.
			return {
				args: [
					"exec",
					"--ephemeral",
					"--skip-git-repo-check",
					"--ignore-user-config",
					"--ignore-rules",
					"-C", dir,
					"-s", "read-only",
					"-c", `mcp_servers.${SERVER_NAME}.url=${JSON.stringify(relayUrl)}`,
					"-c", `mcp_servers.${SERVER_NAME}.default_tools_approval_mode="approve"`,
					// Codex 0.154 DEFERS every MCP tool: none is in the model's tool list, and the
					// only way to reach one is JavaScript inside its `exec` tool (`ALL_TOOLS`,
					// `tools.mcp__<server>__<tool>`). Told to use only this server and to run no
					// commands, the model then often answers that the server has no tools, after a
					// tools/list that succeeded on the wire (1 run in 2 against the fake server,
					// 2026-11-28). Naming the server's namespace here puts its tools in the model's
					// tool list directly, as functions in the `mcp__alethia` namespace.
					"-c", `features.code_mode.direct_only_tool_namespaces=${JSON.stringify([`mcp__${SERVER_NAME}`])}`,
					"-c", 'approval_policy="never"',
					"-o", join(dir, "last-message.txt"),
					prompt,
				],
				env: {},
			};
		},
		finalText(out, dir) {
			try {
				return readFileSync(join(dir, "last-message.txt"), "utf8").trim() || null;
			} catch {
				return out.stdout.trim().slice(-2000) || null;
			}
		},
	},
	gemini: {
		bin: "gemini",
		versionArgs: ["--version"],
		prepare(dir, relayUrl, prompt) {
			// The one server goes in a WORKSPACE settings file, `<run dir>/.gemini/settings.json`,
			// which leaves ~/.gemini untouched. Not a system settings file: since 0.71 Gemini CLI
			// skips one whose directory is not owned by root, and a temp directory never is.
			// Workspace settings load only in a trusted folder; the run's directory is a fresh empty
			// temp dir, so trusting it (--skip-trust) trusts nothing else. `mcp.allowed` and
			// --allowed-mcp-server-names keep any server the person configured out of the run, the
			// `gemini mcp list` probe included.
			mkdirSync(join(dir, ".gemini"));
			writeFileSync(join(dir, ".gemini", "settings.json"), JSON.stringify(geminiWorkspaceSettings(relayUrl, process.env)));
			return {
				args: ["-p", prompt, "--output-format", "json", "--allowed-mcp-server-names", SERVER_NAME, "--skip-trust"],
				env: { GEMINI_CLI_TRUST_WORKSPACE: "true" },
			};
		},
		// Without model credentials Gemini CLI asks on stdin to open a browser sign-in and waits for
		// ever; it connects to no MCP server before that. The run is stopped at the prompt.
		stopOn: [{ pattern: GEMINI_AUTH_PROMPT, reason: GEMINI_AUTH_UNAVAILABLE }],
		// What still shows the client's own handshake when the model cannot run: `gemini mcp list`
		// connects to each configured server (initialize, then ping) without signing in. It does not
		// list tools, so tools/list stays not called.
		probeArgs: ["mcp", "list"],
		finalText(out) {
			try {
				const parsed = JSON.parse(out.stdout);
				return typeof parsed.response === "string" ? parsed.response : null;
			} catch {
				return out.stdout.trim().slice(-2000) || null;
			}
		},
	},
};

/** Runs one client through the relay and returns its record. */
async function runClient(id, { upstream, token, opts, redact }) {
	const client = CLIENTS[id];
	const base = { client: id, label: ROW_LABELS[id], bin: client.bin };
	const version = await run(client.bin, client.versionArgs, { cwd: tmpdir(), env: childEnv(opts.tokenEnv), timeoutS: 30 });
	if (version.missing) {
		return { ...base, skipped: true, reason: `not installed: no \`${client.bin}\` on PATH` };
	}
	const versionText = redact(`${version.stdout}${version.stderr}`.trim().split("\n")[0] ?? "");

	const dir = mkdtempSync(join(tmpdir(), `mcp-matrix-${id}-`));
	const relay = await startRelay(upstream, token);
	try {
		const { args, env } = client.prepare(dir, relay.url, promptFor(opts.project, opts.planJob));
		process.stderr.write(`mcp-matrix: running ${ROW_LABELS[id]} (${versionText})…\n`);
		const out = await run(client.bin, args, { cwd: dir, env: childEnv(opts.tokenEnv, env), timeoutS: opts.timeoutS, stopOn: client.stopOn ?? [] });
		if (out.stopped !== null) {
			process.stderr.write(`mcp-matrix: stopped ${ROW_LABELS[id]}: ${out.stopped}\n`);
			// The model never ran. The client's own connection probe, through the same relay, still
			// shows its handshake.
			if (client.probeArgs) await run(client.bin, client.probeArgs, { cwd: dir, env: childEnv(opts.tokenEnv, env), timeoutS: 60 });
		}
		const summary = summarize(relay.exchanges);
		if (out.stopped !== null) {
			// Every step the model would have taken carries the reason it could not.
			for (const step of Object.values(summary.steps)) {
				if (step.outcome === "not_called") step.detail = out.stopped;
			}
		} else if (summary.steps.connect.outcome === "not_called" && (out.code !== 0 || out.timedOut)) {
			summary.steps.connect.detail = out.timedOut
				? `the client timed out after ${opts.timeoutS}s without reaching the server`
				: `the client exited ${out.code} before reaching the server (stderr_tail in the record)`;
		}
		// A step the model never reached because the client itself failed says so, rather than
		// reading as the model's choice.
		if ((out.code !== 0 || out.timedOut) && out.stopped === null) {
			for (const step of Object.values(summary.steps)) {
				if (step.outcome === "not_called" && step.detail === null) {
					step.detail = out.timedOut ? "the client timed out" : `the client exited ${out.code} (stderr_tail in the record)`;
				}
			}
		}
		return {
			...base,
			skipped: false,
			version: versionText,
			exit_code: out.code,
			timed_out: out.timedOut,
			stopped: out.stopped,
			duration_ms: out.ms,
			...summary,
			model_reply: redact(client.finalText(out, dir))?.slice(0, 2000) ?? null,
			stderr_tail: redact(out.stderr.trim().slice(-1000)) || null,
		};
	} finally {
		await relay.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

// ── the docs table ────────────────────────────────────────────────────────────────────────────────

/** One table cell for a step outcome; `|` and newlines are escaped so the row stays one row. */
function cell(step) {
	const words = { passed: "passed", refused: "refused", failed: "**failed**", not_called: "not called", not_applicable: "n/a" };
	const text = step.detail ? `${words[step.outcome] ?? step.outcome}: ${step.detail}` : words[step.outcome] ?? step.outcome;
	return text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

/** The §1 row for one client record. */
function rowFor(record, date) {
	const s = record.steps;
	const revision = record.protocol.negotiated ?? record.protocol.requested ?? "none";
	const connect = s.connect.outcome === "passed" ? `passed, revision ${revision}` : cell(s.connect);
	return `| ${record.label} | ${record.version.replace(/\|/g, "\\|")} (\`pnpm mcp:matrix\`, ${date}) | ${connect} | not tested: the script's relay sends a bearer | ${cell(s.list_tools)} | ${cell(s.read_call)} | ${cell(s.request_apply)} | ${cell(s.wait_for_job)} |`;
}

/** Rewrites the scripted rows and the marker note of docs/agent-compat.md §1 from `result`. */
function updateDoc(result) {
	let doc = readFileSync(DOC_PATH, "utf8");
	const date = result.started_at.slice(0, 10);
	for (const record of result.clients) {
		if (record.skipped) continue;
		const prefix = `| ${record.label} |`;
		const lines = doc.split("\n");
		const at = lines.findIndex((line) => line.startsWith(prefix));
		if (at === -1) die(`docs/agent-compat.md has no row starting "${prefix}"`);
		lines[at] = rowFor(record, date);
		doc = lines.join("\n");
	}
	const begin = "<!-- mcp-matrix:begin -->";
	const end = "<!-- mcp-matrix:end -->";
	const from = doc.indexOf(begin);
	const to = doc.indexOf(end);
	if (from === -1 || to === -1 || to < from) die("docs/agent-compat.md has no mcp-matrix markers");
	const ran = result.clients.filter((c) => !c.skipped).map((c) => c.label);
	const skipped = result.clients.filter((c) => c.skipped).map((c) => `${c.label} (${c.reason})`);
	const note = [
		begin,
		`The ${ran.join(", ") || "(no)"} row${ran.length === 1 ? "" : "s"} above came from \`pnpm mcp:matrix\` against \`${result.endpoint}\` on ${date} (UTC), not from a hand run.`,
		"Each cell is what the server answered on the wire, read by the script's relay, not the model's",
		`account of it.${skipped.length > 0 ? ` Skipped: ${skipped.join(", ")}.` : ""} The JSON record of the run is kept outside the repo.`,
		end,
	].join("\n");
	doc = doc.slice(0, from) + note + doc.slice(to + end.length);
	writeFileSync(DOC_PATH, doc);
}

// ── the built-in fake server (self-test and --fake-upstream) ──────────────────────────────────────

/** A tiny 2025-era MCP server that demands `token`, for checking the relay and the summary. */
async function startFakeUpstream(token) {
	const tools = [
		{ name: "list_resources", description: "List resources of a kind.", inputSchema: { type: "object", properties: { kind: { type: "string" }, filter: { type: "object" } }, required: ["kind"] } },
		{ name: "request_apply", description: "Ask a person to approve applying a plan.", inputSchema: { type: "object", properties: { plan_job_id: { type: "string" }, reason: { type: "string" } }, required: ["plan_job_id"] } },
		{ name: "wait_for_job", description: "Wait for a job or an approval.", inputSchema: { type: "object", properties: { job_id: { type: "string" }, approval_id: { type: "string" }, timeout_s: { type: "number" } } } },
	];
	/** The canned answer to one JSON-RPC request. */
	const answer = (m) => {
		const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
		const tool = (structuredContent) => ok({ content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent });
		switch (m.method) {
			case "initialize": {
				const asked = m.params?.protocolVersion;
				const served = ["2025-11-25", "2025-06-18", "2025-03-26"];
				return ok({ protocolVersion: served.includes(asked) ? asked : served[0], capabilities: { tools: {} }, serverInfo: { name: "fake-alethia", version: "0" } });
			}
			case "tools/list":
				return ok({ tools });
			case "tools/call": {
				const { name, arguments: args } = m.params ?? {};
				if (name === "list_resources" && args?.kind === "project") return tool({ items: [{ id: "proj-1", name: "demo" }], has_more: false });
				if (name === "list_resources" && args?.kind === "job") return tool({ items: [{ id: "plan-1", type: "plan", status: "succeeded", project: "demo" }], has_more: false });
				if (name === "request_apply") return tool({ approval_id: "appr-1", status: "pending", approve_url: "https://example.invalid/a", digest_prefix: "abcd1234", job_id: null });
				if (name === "wait_for_job") return tool({ status: "pending", done: false, retry_after_s: 5 });
				return { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `unknown tool ${name}` } };
			}
			case "ping":
				return ok({});
			default:
				return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } };
		}
	};
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const messages = parseJsonMessages(Buffer.concat(chunks).toString("utf8"));
		const replies = messages.filter((m) => "id" in m && typeof m.method === "string").map(answer);
		if (replies.length === 0) {
			res.writeHead(202).end();
			return;
		}
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(replies.length === 1 ? replies[0] : replies));
	});
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return { url: `http://127.0.0.1:${port}/api/mcp`, close: () => new Promise((ok) => server.close(() => ok())) };
}

/**
 * A fake console for `--login`: the protected-resource and authorization-server documents, the
 * matrix client's metadata document, an authorize endpoint that redirects at once (as a person
 * clicking Allow would), and a token endpoint that checks the PKCE verifier. `behaviour.authorize`
 * picks what the authorize endpoint answers; `seen` records what each endpoint was sent.
 */
async function startFakeAuthServer(accessToken) {
	const behaviour = { authorize: "allow" };
	const seen = { authorize: null, token: null };
	const codes = new Map();
	let base = "";
	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", base);
		const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const issuer = `${base}/api/auth`;
		if (url.pathname === "/.well-known/oauth-protected-resource/api/mcp") return json(200, { resource: `${base}/api/mcp`, authorization_servers: [issuer] });
		if (url.pathname === "/.well-known/oauth-authorization-server/api/auth") {
			return json(200, {
				issuer,
				authorization_endpoint: `${issuer}/oauth2/authorize`,
				token_endpoint: `${issuer}/oauth2/token`,
				code_challenge_methods_supported: ["S256"],
				client_id_metadata_document_supported: true,
				authorization_response_iss_parameter_supported: true,
			});
		}
		if (url.pathname === MATRIX_CLIENT_PATH) {
			return json(200, { client_id: `${base}${MATRIX_CLIENT_PATH}`, client_name: "Alethia MCP matrix", redirect_uris: [MATRIX_REDIRECT_URI], token_endpoint_auth_method: "none" });
		}
		if (url.pathname === "/api/auth/oauth2/authorize") {
			const q = url.searchParams;
			seen.authorize = Object.fromEntries(q);
			const redirect = new URL(q.get("redirect_uri") ?? "");
			const back = (params) => {
				for (const [k, v] of Object.entries(params)) redirect.searchParams.set(k, v);
				res.writeHead(302, { location: redirect.toString() }).end();
			};
			if (behaviour.authorize === "deny") return back({ error: "access_denied", state: q.get("state"), iss: issuer });
			if (behaviour.authorize === "wrong-iss") return back({ code: "c-wrong-iss", state: q.get("state"), iss: "https://attacker.invalid" });
			if (behaviour.authorize === "wrong-state") return back({ code: "c-wrong-state", state: "not-the-state", iss: issuer });
			const code = randomBytes(8).toString("hex");
			codes.set(code, { challenge: q.get("code_challenge"), redirectUri: q.get("redirect_uri") });
			return back({ code, state: q.get("state"), iss: issuer });
		}
		if (url.pathname === "/api/auth/oauth2/token" && req.method === "POST") {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
			seen.token = Object.fromEntries(form);
			const issued = codes.get(form.get("code") ?? "");
			codes.delete(form.get("code") ?? "");
			if (!issued || issued.redirectUri !== form.get("redirect_uri") || codeChallengeS256(form.get("code_verifier") ?? "") !== issued.challenge) {
				return json(400, { error: "invalid_grant", error_description: "code, redirect_uri or code_verifier does not match" });
			}
			return json(200, { access_token: accessToken, token_type: "Bearer", expires_in: 3600, scope: form.get("scope") ?? "read plan" });
		}
		return json(404, { error: "not_found" });
	});
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	const address = server.address();
	base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
	return { resource: `${base}/api/mcp`, base, behaviour, seen, close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }) };
}

/** A stand-in for the browser: requests the authorize URL and follows its redirect to the listener. */
function fakeBrowser(url) {
	fetch(url, { redirect: "follow" }).catch(() => {});
	return Promise.resolve(true);
}

/** Runs `--login` against the fake console and records every mismatch into `expect`. */
async function selfTestLogin(token, expect) {
	const as = await startFakeAuthServer(token);
	try {
		const logs = [];
		const log = (line) => logs.push(line);
		let got = { accessToken: null };
		try {
			got = await login({ resource: as.resource, openBrowser: fakeBrowser, log, timeoutMs: 5000 });
		} catch (error) {
			expect(false, `--login against the fake console succeeds (got ${error instanceof Error ? error.message : String(error)})`);
		}
		const a = as.seen.authorize ?? {};
		expect(got.accessToken === token, "--login returns the access token the token endpoint issued");
		expect(a.client_id === `${as.base}${MATRIX_CLIENT_PATH}`, `the authorize request names the matrix client (got ${a.client_id})`);
		expect(/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(a.redirect_uri ?? ""), `the redirect URI is 127.0.0.1 with the listener's port (got ${a.redirect_uri})`);
		expect(a.code_challenge_method === "S256" && /^[A-Za-z0-9_-]{43}$/.test(a.code_challenge ?? ""), "the authorize request carries an S256 challenge");
		expect(a.scope === MATRIX_SCOPES.join(" "), `the authorize request asks for ${MATRIX_SCOPES.join(" ")} (got ${a.scope})`);
		expect(a.resource === as.resource && as.seen.token?.resource === as.resource, "authorize and token requests both name the /api/mcp resource");
		expect(typeof a.state === "string" && a.state.length >= 43, "the authorize request carries a 256-bit state");
		expect(as.seen.token?.redirect_uri === a.redirect_uri, "the token request repeats the redirect URI");
		expect(!logs.some((line) => line.includes(token)), "no progress line carries the token");

		/** The LoginError message of a login that should fail, or a marker when it succeeded. */
		const failure = async (mode, timeoutMs = 5000) => {
			as.behaviour.authorize = mode;
			try {
				await login({ resource: as.resource, openBrowser: fakeBrowser, timeoutMs });
				return "(succeeded)";
			} catch (error) {
				return error instanceof LoginError ? error.message : `(not a LoginError: ${String(error)})`;
			}
		};
		const denied = await failure("deny");
		expect(denied.startsWith("access was not allowed"), `a denial is reported as such (got ${denied})`);
		const wrongIss = await failure("wrong-iss");
		expect(wrongIss.includes("issuer"), `a callback from another issuer is refused (got ${wrongIss})`);
		const wrongState = await failure("wrong-state", 800);
		expect(wrongState.startsWith("no answer from the browser"), `a callback with another state is ignored, and the login times out (got ${wrongState})`);
		as.behaviour.authorize = "allow";
		const noBrowser = await login({ resource: as.resource, openBrowser: () => Promise.resolve(false), timeoutMs: 300 }).then(() => "(succeeded)", (e) => e.message);
		expect(noBrowser.startsWith("no answer from the browser"), `with no browser the login times out cleanly (got ${noBrowser})`);
	} finally {
		await as.close();
	}
}

/**
 * Drives the relay with raw JSON-RPC against the fake server and checks the summary, then checks
 * that a wrong token is reported as a failed connect. Exits non-zero on the first mismatch.
 */
async function selfTest() {
	const token = randomBytes(24).toString("hex");
	const fake = await startFakeUpstream(token);
	const failures = [];
	/** Records a failure when `cond` is false. */
	const expect = (cond, what) => { if (!cond) failures.push(what); };
	try {
		const relay = await startRelay(fake.url, token);
		/** One POST to the relay, as a 2025-06-18 client sends it. */
		const post = (body) => fetch(relay.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify(body) });
		await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "self-test", version: "0" } } });
		await post({ jsonrpc: "2.0", method: "notifications/initialized" });
		await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_resources", arguments: { kind: "project" } } });
		await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "request_apply", arguments: { plan_job_id: "plan-1" } } });
		await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "wait_for_job", arguments: { approval_id: "appr-1", timeout_s: 5 } } });
		const notFound = await fetch(relay.url.replace(/\/[0-9a-f]{32}\//, "/wrong/"), { method: "POST", body: "{}" });
		await relay.close();
		const s = summarize(relay.exchanges);
		expect(notFound.status === 404, "a request outside the relay's secret path is answered 404");
		expect(s.protocol.negotiated === "2025-06-18", `negotiated revision is 2025-06-18 (got ${s.protocol.negotiated})`);
		expect(s.tool_count === 3, `tool count is 3 (got ${s.tool_count})`);
		expect(s.steps.connect.outcome === "passed", "connect passed");
		expect(s.steps.read_call.outcome === "passed" && s.steps.read_call.detail === "1 project", `read call passed with 1 project (got ${JSON.stringify(s.steps.read_call)})`);
		expect(s.steps.request_apply.outcome === "passed" && s.steps.request_apply.detail === "status pending", "request_apply passed, status pending");
		expect(s.steps.wait_for_job.outcome === "passed", "wait_for_job passed");
		expect(!JSON.stringify(s).includes(token), "the token appears nowhere in the record");

		const wrong = await startRelay(fake.url, "not-the-token");
		await fetch(wrong.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) });
		await wrong.close();
		const w = summarize(wrong.exchanges);
		expect(w.steps.connect.outcome === "failed" && String(w.steps.connect.detail).startsWith("HTTP 401"), `a refused token is a failed connect, HTTP 401 (got ${JSON.stringify(w.steps.connect)})`);
		expect(w.steps.wait_for_job.outcome === "not_applicable" && w.steps.wait_for_job.detail === "request_apply was not called", "with no request_apply, wait_for_job is not applicable");

		const refusedApply = summarize([{ httpMethod: "POST", status: 200, protocolVersionHeader: null, requests: [{ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "request_apply" } }], responses: [{ jsonrpc: "2.0", id: 9, result: { isError: true, content: [{ type: "text", text: "plan not found" }] } }], error: null }]);
		expect(refusedApply.steps.request_apply.outcome === "refused" && refusedApply.steps.request_apply.detail === "plan not found", "a tool error from request_apply is recorded as refused, with its message");

		const sse = parseSseMessages('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
		expect(sse.length === 1 && sse[0].id === 1, "an SSE body's data event is parsed");
		expect(redactorFor("s3cret")("a s3cret b s3cret") === "a [redacted] b [redacted]", "redaction replaces every occurrence");

		// A client that waits at Gemini's sign-in prompt is stopped at once, with the reason.
		const promptChild = await run(process.execPath, ["-e", 'process.stdout.write("Opening authentication page in your browser. Do you want to continue? [Y/n]: "); setInterval(() => {}, 1000);'], { cwd: tmpdir(), env: process.env, timeoutS: 20, stopOn: CLIENTS.gemini.stopOn });
		expect(promptChild.stopped === GEMINI_AUTH_UNAVAILABLE && !promptChild.timedOut && promptChild.ms < 10000, `a child at the sign-in prompt is stopped, not timed out (got stopped ${promptChild.stopped}, ${promptChild.ms}ms)`);
		const quietChild = await run(process.execPath, ["-e", 'process.stdout.write("ok")'], { cwd: tmpdir(), env: process.env, timeoutS: 20, stopOn: CLIENTS.gemini.stopOn });
		expect(quietChild.stopped === null && quietChild.code === 0, "a child that prints no prompt runs to its end");

		// Gemini's workspace settings: the relay alone, allowed by name; the API key's auth type only with a key.
		const noKey = geminiWorkspaceSettings("http://127.0.0.1:1/x/mcp", {});
		const withKey = geminiWorkspaceSettings("http://127.0.0.1:1/x/mcp", { GEMINI_API_KEY: "k" });
		expect(Object.keys(noKey.mcpServers).join() === SERVER_NAME && noKey.mcp?.allowed?.join() === SERVER_NAME && noKey.security === undefined, "Gemini settings name only the relay, and no auth type without a key");
		expect(withKey.security?.auth?.selectedType === "gemini-api-key" && !JSON.stringify(withKey).includes('"k"'), "with GEMINI_API_KEY the settings select the API key auth type and never hold the key");

		// Codex is told to put the server's tools in the model's own tool list (#8041).
		const codexArgs = CLIENTS.codex.prepare(tmpdir(), "http://127.0.0.1:1/x/mcp", "p").args;
		expect(codexArgs.includes(`features.code_mode.direct_only_tool_namespaces=["mcp__${SERVER_NAME}"]`), "Codex runs with the server's namespace direct, not deferred behind exec");

		await selfTestLogin(token, expect);
	} finally {
		await fake.close();
	}
	if (failures.length > 0) {
		for (const f of failures) process.stderr.write(`✗ ${f}\n`);
		process.exit(1);
	}
	process.stdout.write("✓ mcp-matrix self-test: relay, summary, redaction and --login behave.\n");
}

// ── --login ───────────────────────────────────────────────────────────────────────────────────────

/** Signs in as the matrix client and returns the access token; exits 2 with the reason on failure. */
async function loginOrDie(upstream, timeoutS) {
	if (new URL(upstream).protocol !== "https:") die("--login needs an https console: a Client ID Metadata Document's URL must be https");
	try {
		const { accessToken } = await login({
			resource: upstream,
			timeoutMs: timeoutS * 1000,
			log: (line) => process.stderr.write(`mcp-matrix: ${line}\n`),
		});
		return accessToken;
	} catch (error) {
		// A LoginError's message is written to be printed; anything else is reported by its kind only,
		// because an unexpected error is not known to be free of a secret.
		die(`--login failed: ${error instanceof LoginError ? error.message : `unexpected ${error instanceof Error ? error.name : typeof error}`}`);
	}
}

// ── main ──────────────────────────────────────────────────────────────────────────────────────────

/** Runs the matrix as the options say and writes the record. */
async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.selfTest) {
		await selfTest();
		return;
	}
	if (opts.from) {
		const record = JSON.parse(readFileSync(opts.from, "utf8"));
		if (record.tool !== "pnpm mcp:matrix" || !Array.isArray(record.clients)) die(`${opts.from} is not a pnpm mcp:matrix record`);
		if (record.endpoint === FAKE_ENDPOINT) die("a record of the built-in fake server is not a compatibility record");
		updateDoc(record);
		process.stdout.write("updated: docs/agent-compat.md §1\n");
		return;
	}
	let fake = null;
	let token;
	let upstream;
	if (opts.fakeUpstream) {
		if (opts.login) die("--login is refused with --fake-upstream: the fake server has no authorization server");
		token = randomBytes(24).toString("hex");
		fake = await startFakeUpstream(token);
		upstream = fake.url;
		opts.project ??= "demo";
	} else {
		if (!opts.url) die("--url is required (the console origin)");
		if (!opts.project && !opts.planJob) die("--project <name> (or --plan-job <id>) is required");
		upstream = endpointOf(opts.url);
		if (opts.login) {
			token = await loginOrDie(upstream, opts.loginTimeoutS);
		} else {
			token = process.env[opts.tokenEnv] ?? "";
			if (token.length === 0) die(`${opts.tokenEnv} is not set: it must hold a bearer token /api/mcp accepts (an MCP OAuth access token), or pass --login`);
		}
	}
	const redact = redactorFor(token);
	const result = {
		tool: "pnpm mcp:matrix",
		started_at: new Date().toISOString(),
		endpoint: fake ? FAKE_ENDPOINT : upstream,
		project: opts.project,
		plan_job: opts.planJob,
		auth: `${opts.login ? "an access token --login obtained as the Alethia MCP matrix client" : fake ? "a bearer the script generated for its fake server" : `a bearer from ${opts.tokenEnv}`}, added by the script's relay; each client's own OAuth (CIMD) is not exercised`,
		clients: [],
	};
	try {
		for (const id of opts.clients) {
			const record = await runClient(id, { upstream, token, opts, redact });
			if (record.skipped) process.stderr.write(`mcp-matrix: skipped ${record.label}: ${record.reason}\n`);
			result.clients.push(record);
		}
	} finally {
		if (fake) await fake.close();
	}
	result.finished_at = new Date().toISOString();

	const outPath = opts.out ?? join(mkdtempSync(join(tmpdir(), "mcp-matrix-")), `mcp-matrix-${result.started_at.replace(/[:.]/g, "-")}.json`);
	const json = redact(JSON.stringify(result, null, 2));
	writeFileSync(outPath, `${json}\n`);

	for (const record of result.clients) {
		if (record.skipped) {
			process.stdout.write(`${record.label}: skipped (${record.reason})\n`);
			continue;
		}
		const s = record.steps;
		process.stdout.write(
			`${record.label} ${record.version}: revision ${record.protocol.negotiated ?? record.protocol.requested ?? "none"}, ${record.tool_count} tools; ` +
				`connect ${s.connect.outcome}, list ${s.list_tools.outcome}, read ${s.read_call.outcome}, request_apply ${s.request_apply.outcome}, wait_for_job ${s.wait_for_job.outcome}` +
				`${record.timed_out ? " (timed out)" : ""}${record.stopped ? ` (stopped: ${record.stopped})` : ""}\n`,
		);
	}
	process.stdout.write(`record: ${outPath}\n`);
	if (opts.updateDoc) {
		if (fake) die("--update-doc is refused with --fake-upstream: a fake server's answers are not a compatibility record");
		updateDoc(result);
		process.stdout.write("updated: docs/agent-compat.md §1\n");
	}
}

await main();
