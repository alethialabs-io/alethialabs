#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE MCP REFUSAL MATRIX OVER REAL HTTP (product exercise PX-L4, #9382; wave spec §4.3).
//
//   node scripts/exercise/mcp-matrix.mjs --url <origin> [--report <file.json>] [--ledger <file.jsonl>] [--delay-ms N]
//   node scripts/exercise/mcp-matrix.mjs --url <origin> --token-env <NAME> --scopes read,plan [...]
//   node scripts/exercise/mcp-matrix.mjs --url <origin> --login [...]
//   node scripts/exercise/mcp-matrix.mjs --self-test
//
// The in-process half (apps/console/tests/exercise/mcp/) runs the whole matrix on every PR with the
// OAuth library's token check stood in. This half asks the same questions of a RUNNING console, where
// nothing is stood in: the real better-auth `requireMcpAuth`, the real route, the real SDK.
//
// TOKEN-LESS CELLS — always measured, need no secret. {no token, a malformed bearer, an expired-shaped
// JWT nobody signed} × {plain, ?readonly, ?features=operations, ?features=<unknown>, ?project=<unknown>}:
// `tools/list`, and on the plain URL a `tools/call` of every remote tool the inventory names
// (docs/exercise/inventory.json, `mcp_remote`). Every answer must be a 401 whose `WWW-Authenticate`
// is a Bearer challenge pointing at this origin's protected-resource document, never a 5xx and never an
// MCP result; and the document it points at must name `<origin>/api/mcp` as its resource.
//
// TOKEN CELLS — measured only when a token is given (`--token-env`, or `--login` through the browser as
// the matrix's own OAuth client, scripts/mcp-matrix/oauth.mjs). An OAuth access token lives an hour, so
// a stored secret cannot feed a nightly; these cells are NOT MEASURED there, and the report says so.
// Per surface: the listing must be exactly what the token's scopes and the URL allow (oracle: each
// tool's kind, scope and group in the inventory); every listed tool is called with arguments its own
// advertised schema forbids, and must be refused by validation (so nothing runs); every tool NOT
// listed is called anyway and must be refused by name. NO CALL IN THIS SCRIPT CAN RUN A TOOL: a listed
// tool is only ever sent arguments its schema refuses, and a tool whose schema has nothing to break is
// not called at all (counted as `not_probed`).
//
// OUTPUT. A report (`--report`, JSON; never the token) and, for each failed assertion class, one line
// of a findings ledger (`--ledger`, docs/exercise/findings.schema.json; charter `layer-c`), which
// `scripts/exercise/file-findings.mjs` files. Exit 0: every measured cell passed. Exit 1: findings.
// Exit 2: blind — the console could not be reached, or nothing was measured. "I did not look" must
// never read as "fine".

import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint } from "./file-findings.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INVENTORY = "docs/exercise/inventory.json";
const MCP_PATH = "/api/mcp";
const REVISION = "2025-06-18";
const SCOPES = ["read", "design", "plan", "apply", "destroy"];

/** The token-less bearer states, each a header value or null for no header. */
const TOKENLESS_STATES = [
	{ label: "no token", header: null },
	{ label: "malformed bearer", header: "Bearer not-a-token" },
	{
		label: "expired unsigned JWT",
		header: `Bearer ${b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "px-matrix" }))}.${b64(
			JSON.stringify({ sub: "px-matrix", aud: "px", exp: 1, iat: 0, scope: SCOPES.join(" ") }),
		)}.cHgtbWF0cml4`,
	},
];

/** The URL narrowings. `tools` marks the one every tool is called under. */
const TOKENLESS_SURFACES = [
	{ label: "plain", query: "", tools: true },
	{ label: "readonly", query: "?readonly", tools: false },
	{ label: "features=operations", query: "?features=operations", tools: false },
	{ label: "features=<unknown>", query: "?features=px_not_a_group", tools: false },
	{ label: "project=<unknown>", query: "?project=px-no-such-project", tools: false },
];

/** @param {string} s */
function b64(s) {
	return Buffer.from(s).toString("base64url");
}

/** @param {string[]} argv @param {string} name */
function opt(argv, name) {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * One POST of a JSON-RPC request to `<origin>/api/mcp<query>`.
 * @param {string} origin @param {string} query @param {string | null} authorization @param {object} message
 * @returns {Promise<{ status: number, headers: Headers, body: any }>}
 */
async function post(origin, query, authorization, message) {
	/** @type {Record<string, string>} */
	const headers = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": REVISION,
	};
	if (authorization) headers.authorization = authorization;
	const res = await fetch(`${origin}${MCP_PATH}${query}`, { method: "POST", headers, body: JSON.stringify(message), redirect: "manual" });
	const text = await res.text();
	let body = null;
	const trimmed = text.trim();
	try {
		if (trimmed.startsWith("{") || trimmed.startsWith("[")) body = JSON.parse(trimmed);
		else {
			const data = trimmed.split("\n").find((line) => line.startsWith("data:"));
			body = data ? JSON.parse(data.slice(5)) : trimmed;
		}
	} catch {
		body = trimmed.slice(0, 200);
	}
	return { status: res.status, headers: res.headers, body };
}

/** @param {number} id @param {string} method @param {object} [params] */
function message(id, method, params) {
	return params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The listing oracle: the inventory's kind, scope and group for a tool.
 * @param {{kind: string, scope: string | null, group: string}} tool @param {string[]} scopes
 * @param {{readonly: boolean, features: string[] | null}} surface
 */
function shouldList(tool, scopes, surface) {
	if (surface.readonly && tool.kind === "write") return false;
	if (surface.features !== null && !surface.features.includes(tool.group)) return false;
	return tool.scope === null || scopes.includes(tool.scope);
}

/**
 * Arguments the advertised input schema forbids, or null when it has nothing to break.
 * @param {any} schema
 */
export function forbiddenArguments(schema) {
	const required = Array.isArray(schema?.required) ? schema.required : [];
	if (required.length > 0) return {};
	const props = schema && typeof schema.properties === "object" ? Object.entries(schema.properties) : [];
	for (const [name, node] of props) {
		const type = node && typeof node === "object" ? node.type : undefined;
		if (type === "string") return { [name]: 12345 };
		if (type === "integer" || type === "number") return { [name]: "px-not-a-number" };
		if (type === "boolean") return { [name]: "px-not-a-boolean" };
		if (type === "array") return { [name]: { px: "not an array" } };
		if (type === "object") return { [name]: ["px", "not", "an", "object"] };
	}
	return null;
}

/**
 * Runs the matrix against `origin`.
 * @param {{ origin: string, tools: Array<{name: string, kind: string, scope: string | null, group: string}>, token?: { bearer: string, scopes: string[] } | null, delayMs?: number }} ctx
 */
export async function runMatrix({ origin, tools, token = null, delayMs = 0 }) {
	/** @type {Array<{cell: string, check: string, ok: boolean, detail: string, tool?: string}>} */
	const results = [];
	const record = (cell, check, ok, detail = "", tool = undefined) => results.push({ cell, check, ok, detail, ...(tool ? { tool } : {}) });
	let id = 0;
	const metadataUrls = new Set();

	/** Checks one answer a token-less request got. */
	const tokenless = (cell, answer, tool) => {
		const challenge = answer.headers.get("www-authenticate") ?? "";
		record(cell, "never a 5xx", answer.status < 500, `status ${answer.status}`, tool);
		record(cell, "refused 401", answer.status === 401, `status ${answer.status}`, tool);
		record(cell, "a Bearer challenge", /^Bearer\b/i.test(challenge), challenge.slice(0, 120), tool);
		record(cell, "no MCP result", !(answer.body && typeof answer.body === "object" && "result" in answer.body), "", tool);
		const pointer = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
		record(cell, "the challenge names resource metadata on this origin", !!pointer && pointer.startsWith(origin), pointer ?? "(none)", tool);
		if (pointer) metadataUrls.add(pointer);
	};

	for (const state of TOKENLESS_STATES) {
		for (const surface of TOKENLESS_SURFACES) {
			const cell = `${state.label} × ${surface.label}`;
			tokenless(cell, await post(origin, surface.query, state.header, message(++id, "tools/list")));
			if (!surface.tools) continue;
			for (const tool of tools) {
				if (delayMs) await sleep(delayMs);
				tokenless(cell, await post(origin, surface.query, state.header, message(++id, "tools/call", { name: tool.name, arguments: {} })), tool.name);
			}
		}
	}
	for (const url of metadataUrls) {
		try {
			const res = await fetch(url);
			const doc = res.ok ? await res.json() : null;
			record("protected-resource metadata", "names <origin>/api/mcp", doc?.resource === `${origin}${MCP_PATH}`, `${res.status} ${doc?.resource ?? ""}`);
		} catch (err) {
			record("protected-resource metadata", "names <origin>/api/mcp", false, String(err));
		}
	}

	let notProbed = 0;
	if (token) {
		const surfaces = [
			{ label: "plain", query: "", readonly: false, features: null },
			{ label: "readonly", query: "?readonly", readonly: true, features: null },
			...[...new Set(tools.map((t) => t.group))].map((g) => ({ label: `features=${g}`, query: `?features=${g}`, readonly: false, features: [g] })),
		];
		for (const surface of surfaces) {
			const cell = `token(${token.scopes.join(",")}) × ${surface.label}`;
			const list = await post(origin, surface.query, `Bearer ${token.bearer}`, message(++id, "tools/list"));
			record(cell, "listing answered", list.status === 200 && Array.isArray(list.body?.result?.tools), `status ${list.status}`);
			const listed = new Map((list.body?.result?.tools ?? []).map((t) => [t.name, t]));
			const expected = tools.filter((t) => shouldList(t, token.scopes, surface)).map((t) => t.name);
			const got = [...listed.keys()];
			record(cell, "listing is what the scopes and URL allow", JSON.stringify(got) === JSON.stringify(expected), `listed ${got.length}, expected ${expected.length}`);
			for (const tool of tools) {
				if (delayMs) await sleep(delayMs);
				const advertised = listed.get(tool.name);
				if (advertised) {
					const args = forbiddenArguments(advertised.inputSchema);
					if (args === null) {
						notProbed++;
						continue;
					}
					const answer = await post(origin, surface.query, `Bearer ${token.bearer}`, message(++id, "tools/call", { name: tool.name, arguments: args }));
					const result = answer.body?.result;
					const refused = answer.body?.error !== undefined || result?.isError === true;
					record(cell, "a listed tool validates its arguments", answer.status === 200 && refused, `status ${answer.status}`, tool.name);
				} else {
					const answer = await post(origin, surface.query, `Bearer ${token.bearer}`, message(++id, "tools/call", { name: tool.name, arguments: {} }));
					const error = answer.body?.error;
					record(cell, "an unlisted tool is refused by name", answer.status < 500 && !!error && String(error.message).includes(tool.name), `status ${answer.status}`, tool.name);
				}
			}
		}
	}
	return { results, notProbed, tokenCells: token ? "measured" : "NOT MEASURED: no token (pass --token-env or --login)" };
}

/**
 * One findings-ledger line per failed check, naming every tool that showed it.
 * @param {Array<{cell: string, check: string, ok: boolean, detail: string, tool?: string}>} results @param {string} runId @param {string} origin
 */
export function findingsOf(results, runId, origin) {
	/** @type {Map<string, {refs: Set<string>, cells: Set<string>, details: Set<string>}>} */
	const byCheck = new Map();
	for (const r of results.filter((x) => !x.ok)) {
		const entry = byCheck.get(r.check) ?? { refs: new Set(), cells: new Set(), details: new Set() };
		if (r.tool) entry.refs.add(r.tool);
		entry.cells.add(r.cell);
		entry.details.add(r.detail);
		byCheck.set(r.check, entry);
	}
	return [...byCheck.entries()].flatMap(([check, entry], i) => {
		const refs = [...entry.refs].sort();
		if (refs.length === 0) return []; // a finding must name an inventory entry; route-level failures stay in the report
		const title = `MCP over HTTP fails the check: ${check}`;
		return [
			{
				schema: "product-exercise-finding/v1",
				id: `px-l4-${runId}-${i + 1}`.slice(0, 80),
				run_id: runId,
				charter: "layer-c",
				surface: "tool",
				ref: refs[0],
				...(refs.length > 1 ? { also_refs: refs.slice(1) } : {}),
				title,
				severity: "sev:2",
				repro: [`node scripts/exercise/mcp-matrix.mjs --url ${origin}`, `cells: ${[...entry.cells].slice(0, 5).join("; ")}`],
				evidence: [...entry.details].slice(0, 5).map((d) => d || "(no detail)"),
				fingerprint: fingerprint("tool", title),
				status: "open",
				security: false,
				wave: "wave:beta-exercise",
			},
		];
	});
}

// ── self-test ───────────────────────────────────────────────────────────────────────────────────

/**
 * A fake console: correct unless `defect` plants one.
 * @param {string | null} defect
 */
async function fakeConsole(defect) {
	const server = createServer((req, res) => {
		const origin = `http://127.0.0.1:${server.address().port}`;
		if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ resource: defect === "wrong-resource" ? `${origin}/api/auth` : `${origin}${MCP_PATH}` }));
			return;
		}
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const msg = JSON.parse(body);
			const name = msg.params?.name;
			if (defect === "500-on-call" && name === "plan") {
				res.writeHead(500);
				res.end("boom");
				return;
			}
			if (defect === "serves-without-token" && name === "list_resources") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [] } }));
				return;
			}
			const challenge =
				defect === "no-metadata-pointer"
					? `Bearer error="invalid_token"`
					: `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"`;
			res.writeHead(401, { "content-type": "application/json", "www-authenticate": challenge });
			res.end(JSON.stringify({ error: "unauthorized" }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Proves the driver passes a correct console and fails each planted defect. Exit code is the test. */
async function selfTest() {
	const tools = [
		{ name: "list_resources", kind: "read", scope: "read", group: "resources" },
		{ name: "plan", kind: "write", scope: "plan", group: "operations" },
	];
	let failed = 0;
	const check = (label, ok) => {
		console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
		if (!ok) failed++;
	};
	for (const defect of [null, "500-on-call", "serves-without-token", "no-metadata-pointer", "wrong-resource"]) {
		const fake = await fakeConsole(defect);
		try {
			const { results, tokenCells } = await runMatrix({ origin: fake.origin, tools });
			const bad = results.filter((r) => !r.ok);
			if (defect === null) {
				check(`a correct console passes (${results.length} checks)`, bad.length === 0 && results.length > 20);
				check("token cells read NOT MEASURED without a token", tokenCells.startsWith("NOT MEASURED"));
			} else {
				check(`planted defect "${defect}" is caught`, bad.length > 0);
			}
			if (defect === "500-on-call") {
				const lines = findingsOf(results, "selftest", fake.origin);
				check("a failed check becomes a ledger line naming its tool", lines.some((l) => l.ref === "plan" && /^[0-9a-f]{24}$/.test(l.fingerprint)));
			}
		} finally {
			await fake.close();
		}
	}
	check("forbiddenArguments breaks a required field by omission", JSON.stringify(forbiddenArguments({ required: ["a"] })) === "{}");
	check("forbiddenArguments breaks a string field by type", forbiddenArguments({ properties: { q: { type: "string" } } })?.q === 12345);
	check("forbiddenArguments refuses to guess on an empty schema", forbiddenArguments({ type: "object", properties: {} }) === null);
	process.exit(failed === 0 ? 0 : 1);
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const argv = process.argv.slice(2);
	if (argv.includes("--self-test")) {
		await selfTest();
	} else {
		const url = opt(argv, "--url");
		if (!url) {
			console.error("usage: mcp-matrix.mjs --url <origin> [--token-env NAME --scopes a,b | --login] [--report f] [--ledger f] | --self-test");
			process.exit(2);
		}
		const origin = new URL(url).origin;
		const inventory = JSON.parse(readFileSync(path.join(ROOT, INVENTORY), "utf8"));
		const tools = (inventory.mcp_remote ?? []).map((t) => ({ name: t.name, kind: t.kind, scope: t.scope ?? null, group: t.group }));
		if (tools.length === 0) {
			console.error(`BLIND: ${INVENTORY} names no remote MCP tool`);
			process.exit(2);
		}
		/** @type {{ bearer: string, scopes: string[] } | null} */
		let token = null;
		const tokenEnv = opt(argv, "--token-env");
		if (tokenEnv) {
			const bearer = process.env[tokenEnv];
			const scopes = (opt(argv, "--scopes") ?? "").split(",").filter(Boolean);
			if (!bearer || scopes.length === 0) {
				console.error(`--token-env ${tokenEnv} needs the variable set and --scopes naming what it was granted`);
				process.exit(2);
			}
			token = { bearer, scopes };
		} else if (argv.includes("--login")) {
			const { login } = await import("../mcp-matrix/oauth.mjs");
			const granted = await login({ resource: `${origin}${MCP_PATH}`, log: (line) => console.error(line) });
			// The scopes the token was GRANTED (the consent may narrow what was asked), agent scopes only.
			const scopes = String(granted.scope ?? "").split(" ").filter((s) => SCOPES.includes(s));
			token = { bearer: granted.accessToken, scopes };
		}
		let run;
		try {
			run = await runMatrix({ origin, tools, token, delayMs: Number(opt(argv, "--delay-ms") ?? 0) });
		} catch (err) {
			console.error(`BLIND: could not run the matrix against ${origin}: ${err instanceof Error ? err.message : String(err)}`);
			process.exit(2);
		}
		const failed = run.results.filter((r) => !r.ok);
		const runId = process.env.GITHUB_RUN_ID ? `gh-${process.env.GITHUB_RUN_ID}` : `local-${Date.now()}`;
		const report = {
			origin,
			tools: tools.length,
			checks: run.results.length,
			failed: failed.length,
			not_probed: run.notProbed,
			token_cells: run.tokenCells,
			failures: failed.slice(0, 200),
		};
		const reportPath = opt(argv, "--report");
		if (reportPath) writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
		const ledgerPath = opt(argv, "--ledger");
		if (ledgerPath) writeFileSync(ledgerPath, findingsOf(run.results, runId, origin).map((l) => JSON.stringify(l)).join("\n") + (failed.length ? "\n" : ""));
		console.log(`MCP matrix over HTTP at ${origin}: ${run.results.length} checks over ${tools.length} tools, ${failed.length} failed; token cells: ${run.tokenCells}`);
		for (const f of failed.slice(0, 40)) console.log(`  FAIL ${f.cell} :: ${f.check}${f.tool ? ` [${f.tool}]` : ""} (${f.detail})`);
		if (run.results.length === 0) process.exit(2);
		process.exit(failed.length === 0 ? 0 : 1);
	}
}
