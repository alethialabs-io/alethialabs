// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Every refusal the MCP surface answers names the next action an agent can take (A-23; #10670).
//
// The refusal table is apps/console/lib/ai/mcp/domains/core/refusals.ts: one entry per code, each with
// a `nextStep`, and a `page` (the console page) when only a person can clear it. tool-error.ts answers
// every refusal from it, falling back to the code's family and then to `refused`, so nothing goes out
// without a next step at run time. This check keeps the table COMPLETE, so the step an agent reads is
// the one written for its code and not a fallback:
//
//   - every code the MCP modules raise is in the table: each `new McpToolRefusal("<code>"` literal
//     under apps/console/lib/ai/mcp (a literal on the next line too), the AI-budget codes
//     (budget-refusal.ts `BUDGET_CODE`), the server actions' refusal kinds a tool passes on (snake_case,
//     lib/actions/result.ts), and the approval codes (lib/approvals/refusal.ts);
//   - every code in the table is lowercase snake_case, has a non-empty next step, and an entry whose
//     next step tells the agent to give the user `console_url` names the page it links.
//
// It reads source text, on purpose and within that boundary: a code raised from a variable that none of
// the tables above lists is not seen, which is why the tables are read rather than assumed.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const title = "Every MCP refusal code has a next step, and a console page where a person must act";

const MCP_DIR = "apps/console/lib/ai/mcp";
const TABLE = `${MCP_DIR}/domains/core/refusals.ts`;
const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/** Every `.ts`/`.tsx` file under `dir`. */
function sources(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...sources(path));
		else if (/\.tsx?$/.test(name) && !name.endsWith(".test.ts")) out.push(path);
	}
	return out;
}

/**
 * The table's entries: `<code>: {` lines inside `REFUSALS = {`, each with its `nextStep:` and `page:`.
 * @param {string} src
 */
function tableEntries(src) {
	const start = src.indexOf("export const REFUSALS = {");
	const end = src.indexOf("} as const satisfies", start);
	if (start === -1 || end === -1) return null;
	const body = src.slice(start, end);
	const entries = new Map();
	const re = /^\t([a-z0-9_A-Z-]+): \{\n([\s\S]*?)^\t\},?$/gm;
	for (let m = re.exec(body); m !== null; m = re.exec(body)) {
		const block = m[2];
		const step = /nextStep:\s*(?:\n\s*)?"((?:[^"\\]|\\.)*)"/.exec(block)?.[1] ?? "";
		const page = /page:\s*"([a-z_]+)"/.exec(block)?.[1] ?? null;
		entries.set(m[1], { step, page });
	}
	return entries;
}

/**
 * Every code the MCP surface raises, with where it was read.
 * @param {string} root
 */
function raisedCodes(root) {
	/** @type {Map<string, string>} */
	const raised = new Map();
	const add = (code, where) => {
		if (!raised.has(code)) raised.set(code, where);
	};
	for (const file of sources(join(root, MCP_DIR))) {
		const rel = relative(root, file);
		if (rel === TABLE) continue;
		const src = readFileSync(file, "utf8");
		for (const m of src.matchAll(/new McpToolRefusal\(\s*"([^"]+)"/g)) add(m[1], rel);
	}
	const budget = readFileSync(join(root, MCP_DIR, "budget-refusal.ts"), "utf8");
	const budgetTable = /const BUDGET_CODE = \{([\s\S]*?)\}/.exec(budget)?.[1] ?? "";
	for (const m of budgetTable.matchAll(/:\s*"([^"]+)"/g)) add(m[1], `${MCP_DIR}/budget-refusal.ts BUDGET_CODE`);
	const result = readFileSync(join(root, "apps/console/lib/actions/result.ts"), "utf8");
	for (const m of result.matchAll(/\{ kind: "([a-z-]+)"/g)) add(m[1].replace(/-/g, "_"), "lib/actions/result.ts kind");
	const approvals = readFileSync(join(root, "apps/console/lib/approvals/refusal.ts"), "utf8");
	const applyCodes = /APPLY_REFUSAL_CODES = \[([\s\S]*?)\]/.exec(approvals)?.[1] ?? "";
	for (const m of applyCodes.matchAll(/"([a-z_]+)"/g)) add(m[1], "lib/approvals/refusal.ts APPLY_REFUSAL_CODES");
	const approvalCodes = /const APPROVAL_ERROR_CODES = \{([\s\S]*?)\} as const/.exec(approvals)?.[1] ?? "";
	for (const m of approvalCodes.matchAll(/^\t([a-z_]+):/gm)) add(m[1], "lib/approvals/refusal.ts APPROVAL_ERROR_CODES");
	return raised;
}

/**
 * @param {{ root: string }} input
 * @returns {Promise<string[]>}
 */
export default async function check({ root }) {
	if (!existsSync(join(root, TABLE))) return [`${TABLE} is missing: no refusal table to read`];
	const entries = tableEntries(readFileSync(join(root, TABLE), "utf8"));
	if (entries === null || entries.size === 0) return [`${TABLE}: no REFUSALS entries were read: nothing was measured`];
	const findings = [];
	const pages = new Set(
		[...(/CONSOLE_PAGES = \{([\s\S]*?)\} as const/.exec(readFileSync(join(root, TABLE), "utf8"))?.[1] ?? "").matchAll(/^\t([a-z_]+):/gm)].map(
			(m) => m[1],
		),
	);
	for (const [code, { step, page }] of entries) {
		if (!SNAKE.test(code)) findings.push(`${TABLE}: ${code} is not lowercase snake_case`);
		if (step.trim().length === 0) findings.push(`${TABLE}: ${code} has no nextStep`);
		if (step.includes("console_url") && page === null) findings.push(`${TABLE}: ${code} sends the user to console_url but names no page`);
		if (page !== null && !pages.has(page)) findings.push(`${TABLE}: ${code} names the page ${page}, which CONSOLE_PAGES does not list`);
	}
	const raised = raisedCodes(root);
	if (raised.size === 0) findings.push(`no raised refusal code was found under ${MCP_DIR}: nothing was measured`);
	for (const [code, where] of raised) {
		if (!SNAKE.test(code)) findings.push(`${where}: raises ${code}, which is not lowercase snake_case`);
		else if (!entries.has(code)) findings.push(`${where}: raises ${code}, which ${TABLE} does not list with a next step`);
	}
	return findings;
}
