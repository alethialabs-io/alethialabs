#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE STATE-MACHINE WRITE-SITE CENSUS (PX-L5, #9383; spec §4.4 step 1, ruling D6).
//
//   node scripts/exercise/state-census.mjs --write       # regenerate docs/exercise/state-machines.md
//   node scripts/exercise/state-census.mjs --check       # fail when the committed file is stale or a
//                                                        # declared machine has an undeclared write
//   node scripts/exercise/state-census.mjs --json        # the census as data, on stdout
//   node scripts/exercise/state-census.mjs --self-test   # planted defects that must be caught
//
// Every state machine of the inventory (docs/exercise/inventory.json, STATE_MACHINES in
// scripts/exercise/lib/declarations.mjs) is a status/state COLUMN typed by a `pgEnum`. For 22 of them
// the legal transitions are written nowhere: they are the union of the places that write the column,
// each with whatever predicate guards it. This census lists every one of those places, read from the
// code, so the implicit machine can be read off one page before anybody declares its table.
//
// WHAT IS A WRITE SITE. Each of these, for a column whose type is one of the machines' enums:
//
//   * drizzle   `.update(<table>).set({ <col>: … })`, `.set(<ident>)` whose object (declared in the
//               same file, or assigned `<ident>.<col> = …`) carries the column, `.insert(<table>)
//               .values(…)` (the explicit value, or the column default), and the `set:` of an
//               `onConflictDoUpdate`;
//   * SQL       `UPDATE <table> SET <col> = …` and `INSERT INTO <table> (…, <col>, …)`, in
//               programmables.sql and in every `sql\`…\`` template of the scanned TypeScript, plus
//               `ON CONFLICT … DO UPDATE SET <col> = …`;
//   * writers   calls of the functions that write a declared machine for their caller —
//               `transitionEnv(…, "<event>")` and `setEnvStatus(…, [from], "to")` (environment) —
//               and every TypeScript call of a SQL function that contains a write site.
//
// An insert's values wrapped in a pass-through builder (`signedJob({ … })`, PASS_THROUGH_BUILDERS) are
// read as the object inside, and a spread in an inserted object (`{ ...values, k: v }`) is read as the
// object it names when this file builds it, else as values its caller passes. A guard built by a
// same-file helper (`.where(stillClaimedBy(id, runner))`) is read through the helper's drizzle predicate.
// A write of a declared machine that names its event through the table (`JOB_EVENTS.cancel.to` under a
// guard on `JOB_EVENTS.cancel.from`) is read as that event.
//
// For each site it records the target state(s) (string literals of the enum in the value; anything
// else is DYNAMIC and quoted), the guard (the `.where(…)`/`WHERE` text) and, when the guard tests
// the status column, the from-states it names. That from → to pair, read site by site, IS the
// implicit table.
//
// DECLARED MACHINES ARE HELD TO THEIR TABLE. For a machine with a declared table (DECLARED below),
// every write site must be one of the table's events — a writer call naming an event, the CAS
// function the table drives, or an insert of an initial state — or be named in ESCAPES with its
// reason. Anything else is UNDECLARED and fails `--check`: "a write site that does not match a
// declared event fails it once a machine is declared" (spec §4.4). The four D6 declarations (job,
// component, promotion, apply approval; PX-L5a–d) add their row to DECLARED when they land; job,
// component and promotion have.
//
// It is DETERMINISTIC: no clock, no git, no line numbers (a site is named by file › function and an
// ordinal), so the page only moves when a write moves. An empty scan, or one under the floors, is
// a REFUSAL (exit 1), never a page of zeros. Do NOT pipe it: a pipe reports its last command's exit.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_MACHINES } from "./lib/declarations.mjs";
import { exportConstValue, matchClose, objectEntries, stringArray, stringLiteral, tsLiteralEnd } from "./lib/ts-parse.mjs";
import { byCodeUnit, makeTree } from "./lib/tree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CENSUS_PATH = "docs/exercise/state-machines.md";
const REGENERATE = "node scripts/exercise/state-census.mjs --write";

/** A refusal: the instrument could not measure. Printed apart from a finding. */
export class Refusal extends Error {}

/**
 * The floors under which a scan is a refusal, not a measurement. Set well under the 2026-12-16
 * reading (27 machines, 260 write sites over 44 columns, 2 795 files) so ordinary churn never trips them, and
 * high enough that a parser that silently stopped matching does.
 */
export const FLOORS = { machines: 27, columns: 35, sites: 200, files: 1500 };

// ── what is scanned ─────────────────────────────────────────────────────────────────────────────

/** Where the schema lives: every pgTable and pgEnum the census attributes a write to. */
const SCHEMA_GLOBS = [
	{ dir: "apps/console/lib/db/schema", test: (r) => r.endsWith(".ts") },
	{ dir: "packages/support/src", test: (r) => /\/(?:schema|enums)\.ts$/.test(r) },
	{ dir: "packages/platform/src", test: (r) => /\/(?:schema|enums|console-refs)\.ts$/.test(r) },
];

/** Where writes are looked for: the product's own source. */
const SCAN_DIRS = ["apps/console", "ee/src", "packages"];

/**
 * Paths that are not the product writing its own state: tests and their fixtures, the e2e and
 * browser suites, the migrations (history, replayed once), the seed data, the dev/ops scripts, type
 * declarations and stories.
 */
const EXCLUDE =
	/(?:^|\/)(?:tests?|e2e|__tests__|__mocks__|fixtures|scripts|migrations|seed|node_modules|coverage|generated)\/|\.(?:test|spec|stories)\.[cm]?[tj]sx?$|\.d\.ts$/;

/**
 * @param {string} rel
 * @returns {boolean}
 */
function scannable(rel) {
	if (!/\.(?:ts|tsx|mts|sql)$/.test(rel)) return false;
	if (EXCLUDE.test(rel)) return false;
	if (rel.startsWith("packages/") && !/^packages\/[^/]+\/src\//.test(rel)) return false;
	return true;
}

// ── declared machines ───────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} DeclaredMachine
 * @property {string} enum                 the machine's key in STATE_MACHINES
 * @property {string[]} columns            the `table.column`s the table governs
 * @property {{file: string, marker: string}} table   where the event table is declared
 * @property {string[]} initial            states an insert may write
 * @property {{callee: string, event?: number, from?: number, to?: number}[]} writers
 *           functions that write the column for their caller, and which argument names the event
 *           (or the from-set and the target)
 * @property {string[]} casFunctions       SQL functions whose UPDATE the table drives (the CAS)
 * @property {string[]} checks             CHECK_CALLS that hold a dynamic write to the table
 * @property {string} tableModule          the shared-table module (apps/console/lib/state-machines/)
 */

/** @type {DeclaredMachine[]} */
export const DECLARED = [
	{
		enum: "project_status",
		columns: ["project_environments.status"],
		table: { file: "apps/console/lib/db/env-status.ts", marker: "ENV_TRANSITIONS" },
		initial: ["DRAFT"],
		writers: [
			{ callee: "transitionEnv", event: 2 },
			{ callee: "setEnvStatus", from: 2, to: 3 },
		],
		casFunctions: ["set_env_status"],
		checks: [],
		tableModule: "apps/console/lib/state-machines/environment.ts",
	},
	{
		enum: "pkg:support_case_status",
		columns: ["support_cases.status"],
		table: { file: "apps/console/lib/state-machines/support.ts", marker: "SUPPORT_CASE_EVENTS" },
		initial: ["open"],
		writers: [],
		casFunctions: [],
		checks: ["assertTransition", "assertCaseTransition"],
		tableModule: "apps/console/lib/state-machines/support.ts",
	},
	{
		enum: "provision_job_status",
		columns: ["jobs.status"],
		table: { file: "apps/console/lib/state-machines/job.ts", marker: "JOB_EVENTS" },
		initial: ["QUEUED"],
		writers: [],
		casFunctions: ["claim_next_job", "update_job_status", "recover_stale_jobs"],
		checks: [],
		tableModule: "apps/console/lib/state-machines/job.ts",
	},
	{
		// PX-L5b (#9388). Every column typed `component_status`; the model test holds this list to the
		// census's own reading of the schema, so a new component table cannot fall outside it.
		enum: "component_status",
		columns: [
			"project_addons.status",
			"project_caches.status",
			"project_cluster.status",
			"project_container_registries.status",
			"project_databases.status",
			"project_dns.status",
			"project_helm_registries.status",
			"project_iac_sources.status",
			"project_network.status",
			"project_nosql_tables.status",
			"project_observability.status",
			"project_queues.status",
			"project_secrets.status",
			"project_services.status",
			"project_storage_buckets.status",
			"project_topics.status",
		],
		table: { file: "apps/console/lib/state-machines/component.ts", marker: "COMPONENT_EVENTS" },
		initial: ["PENDING"],
		writers: [],
		casFunctions: [],
		checks: ["componentTarget"],
		tableModule: "apps/console/lib/state-machines/component.ts",
	},
	{
		// PX-L5c (#9389). Every write goes through transitionPromotion (lib/promotions/transition.ts),
		// whose third argument is the event; the entry point itself is an ESCAPE below.
		enum: "promotion_status",
		columns: ["environment_promotions.status"],
		table: { file: "apps/console/lib/state-machines/promotion.ts", marker: "PROMOTION_EVENTS" },
		initial: ["PENDING_PLAN"],
		writers: [{ callee: "transitionPromotion", event: 2 }],
		casFunctions: [],
		checks: [],
		tableModule: "apps/console/lib/state-machines/promotion.ts",
	},
	{
		enum: "apply_approval_status",
		columns: ["apply_approvals.status"],
		table: { file: "apps/console/lib/state-machines/apply-approval.ts", marker: "APPLY_APPROVAL_EVENTS" },
		initial: ["pending"],
		writers: [],
		casFunctions: [],
		checks: [],
		tableModule: "apps/console/lib/state-machines/apply-approval.ts",
	},
];

/**
 * Write sites of a declared machine that are deliberately NOT an event of its table, each with the
 * reason. A site matched here is listed as ESCAPE, not UNDECLARED. Keyed `file › function`.
 * @type {Record<string, Record<string, string>>}
 */
export const ESCAPES = {
	project_status: {
		"apps/console/lib/breakglass/actions.ts › unstickEnv":
			"break-glass: an operator moves a stuck environment to a status they name, audited, outside the table on purpose (lib/breakglass)",
		"apps/console/lib/db/env-status.ts › setEnvStatus":
			"the CAS entry point itself: it forwards its caller's from-set and target, so its callers are the write sites",
		"apps/console/lib/db/env-status.ts › transitionEnv":
			"the table entry point itself: it forwards its caller's event, so its callers are the write sites",
	},
	component_status: {
		"apps/console/lib/projects/write-components.ts › writeComponents":
			"a design's component rows, built from the form data, whose schemas omit `status` (componentAutoFields, lib/validations/project-form.schema.ts): the column default PENDING, the initial state, is what is inserted",
		"apps/console/lib/projects/write-components.ts › subRows":
			"a design's component rows, built from the form data, whose schemas omit `status` (componentAutoFields, lib/validations/project-form.schema.ts): the column default PENDING, the initial state, is what is inserted",
		"apps/console/lib/addons/inspection-persistence.ts › recordAddonHealth":
			"an ArgoCD health read-back: addonComponentStatus yields only ACTIVE, FAILED or CREATING, the targets of applySucceeded, applyFailed and applyStart, which fire from any state (not gated on the environment: a drift read settling after a teardown, digest #9419)",
		"apps/console/lib/jobs/finalize-deployment.ts › setIacSourceStatus":
			"forwards its caller's target, typed CREATING | DESTROYING | FAILED: the applyStart, destroyStart and applyFailed events, each from any state (callers: the jobs status route, recordJobFailed)",
	},
	promotion_status: {
		"apps/console/lib/promotions/transition.ts › transitionPromotion":
			"the table entry point itself: it writes its caller's event's target under the event's from-set, so its callers are the write sites",
	},
};

// ── schema ──────────────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Column
 * @property {string} tableVar   the drizzle table's identifier
 * @property {string} table      the SQL table name
 * @property {string} key        the column's property key
 * @property {string} column     the SQL column name (snake_case of the key)
 * @property {string} enum       the pgEnum's SQL name
 * @property {string|null} defaultValue the `.default("…")`, if any
 * @property {string} file
 */

/**
 * snake_case of a drizzle property key, as `casing: "snake_case"` maps it.
 * @param {string} key
 * @returns {string}
 */
function snake(key) {
	return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/**
 * Every pgEnum (identifier → SQL name and values) and every column typed by one.
 * @param {import("./lib/tree.mjs").Tree} tree
 * @returns {{enums: Map<string, {name: string, values: string[], file: string}>, columns: Column[]}}
 */
export function readSchema(tree) {
	const files = SCHEMA_GLOBS.flatMap((g) => tree.list(g.dir, g.test));
	/** @type {Map<string, {name: string, values: string[], file: string}>} */
	const enums = new Map();
	for (const file of files) {
		const src = tree.read(file);
		for (const m of src.matchAll(/(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*pgEnum\(\s*"([a-z0-9_]+)"\s*,\s*\[/g)) {
			const open = (m.index ?? 0) + m[0].length - 1;
			const prior = enums.get(m[1]);
			if (prior && prior.name !== m[2]) throw new Refusal(`enum identifier ${m[1]} names two enums: ${prior.name} (${prior.file}) and ${m[2]} (${file})`);
			if (!prior) enums.set(m[1], { name: m[2], values: stringArray(src, open), file });
		}
	}
	/** @type {Column[]} */
	const columns = [];
	const seen = new Set();
	for (const file of files) {
		const src = tree.read(file);
		for (const m of src.matchAll(/(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*pgTable\(\s*"([a-z0-9_]+)"\s*,\s*/g)) {
			const open = src.indexOf("{", (m.index ?? 0) + m[0].length);
			if (open === -1) continue;
			for (const e of objectEntries(src, open)) {
				if (e.key === null) continue;
				const call = /^([A-Za-z0-9_$]+)\(\s*(?:"([a-z0-9_]+)")?/.exec(e.value);
				if (!call) continue;
				const en = enums.get(call[1]);
				if (!en) continue;
				const def = /\.default\(\s*"([^"]+)"\s*\)/.exec(e.value);
				const id = `${m[2]}.${call[2] ?? snake(e.key)}`;
				if (seen.has(`${m[1]}|${id}`)) continue;
				seen.add(`${m[1]}|${id}`);
				columns.push({
					tableVar: m[1],
					table: m[2],
					key: e.key,
					column: call[2] ?? snake(e.key),
					enum: en.name,
					defaultValue: def ? def[1] : null,
					file,
				});
			}
		}
	}
	return { enums, columns };
}

// ── source text helpers ─────────────────────────────────────────────────────────────────────────

/**
 * `src` with every comment blanked to spaces (offsets kept), so a comment that quotes an UPDATE is
 * never read as one. Strings and templates are kept: SQL lives in them.
 * @param {string} src
 * @param {boolean} sqlFile `--` line comments instead of TypeScript's
 * @returns {string}
 */
function stripComments(src, sqlFile) {
	const out = src.split("");
	if (sqlFile) {
		let inStr = false;
		for (let i = 0; i < src.length; i++) {
			if (src[i] === "'") inStr = !inStr;
			if (!inStr && src[i] === "-" && src[i + 1] === "-") {
				while (i < src.length && src[i] !== "\n") out[i++] = " ";
			}
		}
		return out.join("");
	}
	for (let i = 0; i < src.length; i++) {
		const end = tsLiteralEnd(src, i);
		if (end === -1) continue;
		if (src[i] === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
			for (let j = i; j <= end; j++) if (src[j] !== "\n") out[j] = " ";
		}
		// A template's `${…}` may hold code with comments; the census reads templates as SQL, where
		// that code is only ever an interpolated value, so leave it.
		i = end;
	}
	return out.join("");
}

/**
 * Whitespace collapsed, capped at `max` characters.
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
function squash(text, max = 180) {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Keywords that look like a function head to the enclosing-function scan but are not one. */
const NOT_A_NAME = new Set(["if", "for", "while", "switch", "catch", "return", "function", "async", "await", "new", "typeof", "else", "do", "try"]);

/**
 * The name of the function the offset sits in: the nearest preceding function head (TypeScript) or
 * `CREATE … FUNCTION` (SQL). "<module>" when none.
 * @param {string} src
 * @param {number} at
 * @param {boolean} sqlFile
 * @returns {string}
 */
function enclosingFunction(src, at, sqlFile) {
	return enclosing(src, at, sqlFile).name;
}

/**
 * The enclosing function's name and the offset of its head.
 * @param {string} src
 * @param {number} at
 * @param {boolean} sqlFile
 * @returns {{name: string, at: number}}
 */
function enclosing(src, at, sqlFile) {
	const head = src.slice(0, at);
	if (sqlFile) {
		let best = { at: 0, name: "<module>" };
		for (const m of head.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?([a-z0-9_]+)/gi)) best = { at: m.index ?? 0, name: m[1] };
		return best;
	}
	/** @type {{at: number, name: string, end?: number}[]} */
	const heads = [];
	const patterns = [
		/(?:^|[\s(;{}])function\s*\*?\s*([A-Za-z0-9_$]+)\s*(?:<[^>]*>)?\s*\(/g,
		/(?:^|\n)\s*(?:export\s+)?(?:const|let)\s+([A-Za-z0-9_$]+)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z0-9_$]+\s*=>)/g,
		/\n[ \t]+(?:(?:public|private|protected|static|async|readonly)\s+)*([A-Za-z0-9_$]+)\s*\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{/g,
		/\n[ \t]+([A-Za-z0-9_$]+)\s*:\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/g,
	];
	for (const re of patterns) {
		for (const m of head.matchAll(re)) {
			if (NOT_A_NAME.has(m[1])) continue;
			heads.push({ at: (m.index ?? 0) + m[0].indexOf(m[1]), name: m[1] });
		}
	}
	// `const handler = withAuth(async (req) => { … })`: a function wrapped in a call is named by the
	// const. Its extent is the CALL — read to the call's own closing paren, never the head-to-`;`
	// guess `bodyEnd` makes, which cannot find a body after `)` and so fell back to "enclosing" for
	// the rest of the file. A METHOD call (`rows.map((r) => …)`, `Promise.all(…)`) is not a wrapper:
	// its callback is a value computed inside the surrounding function, which stays the site's owner
	// whether the write is inside the callback or after the statement.
	const wrapped = /(?:^|\n)\s*(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*(?::[^=\n]+)?=\s*([A-Za-z0-9_$.]+)(?:<[^>\n]*>)?(\()\s*(?:async\s*)?(?:\(|function\b|[A-Za-z0-9_$]+\s*=>)/dg;
	for (const m of head.matchAll(wrapped)) {
		if (NOT_A_NAME.has(m[1]) || m[2].includes(".")) continue;
		const open = m.indices?.[3]?.[0] ?? -1;
		heads.push({ at: (m.index ?? 0) + m[0].indexOf(m[1]), name: m[1], end: open === -1 ? -1 : matchClose(src, open) });
	}
	// The innermost function whose BODY contains the offset: a helper declared earlier in the same
	// function (and already closed) is not where the write is.
	heads.sort((a, b) => b.at - a.at);
	for (const h of heads) {
		const end = h.end ?? bodyEnd(src, h.at + h.name.length);
		if (end === -1 || end >= at) return { at: h.at, name: h.name };
	}
	return { at: 0, name: "<module>" };
}

/**
 * Where the body of the function whose name ends at `from` ends: its closing brace, or the end of
 * an arrow's expression body. -1 when it cannot be read (then the head is taken as enclosing).
 * @param {string} src
 * @param {number} from
 * @returns {number}
 */
function bodyEnd(src, from) {
	let i = from;
	// to the parameter list (or a bare arrow parameter), within the head
	const window = src.slice(i, i + 300);
	const paren = window.search(/\(/);
	const arrowFirst = /^\s*(?::[^=]+)?=\s*(?:async\s+)?[A-Za-z0-9_$]+\s*=>/.exec(window);
	if (arrowFirst) i += arrowFirst[0].length;
	else {
		if (paren === -1) return -1;
		const close = matchClose(src, i + paren);
		if (close === -1) return -1;
		i = close + 1;
	}
	// past a return type to `{` or `=>`
	for (; i < src.length; i++) {
		const skip = tsLiteralEnd(src, i);
		if (skip !== -1) {
			i = skip;
			continue;
		}
		if (src[i] === "<") {
			// a generic in the return type: skip to its close
			let depth = 0;
			for (; i < src.length; i++) {
				if (src[i] === "<") depth++;
				else if (src[i] === ">" && src[i - 1] !== "=") {
					depth--;
					if (depth === 0) break;
				}
			}
			continue;
		}
		if (src[i] === "{") {
			const close = matchClose(src, i);
			// an object-literal return type (`): { a: T } {`): the body is the NEXT brace
			if (close !== -1 && /^\s*(?:\{|=>|\[\]|\|)/.test(src.slice(close + 1, close + 20))) {
				i = close;
				continue;
			}
			return close;
		}
		if (src[i] === "=" && src[i + 1] === ">") {
			let j = i + 2;
			while (/\s/.test(src[j] ?? "")) j++;
			if (src[j] === "{") return matchClose(src, j);
			return exprEnd(src, j);
		}
		if (src[i] === ";") return -1;
	}
	return -1;
}

/**
 * The end of an expression starting at `i`: the first top-level `;` or `,`, a bracket closing below
 * the start, or a line break not followed by a continuation.
 * @param {string} src
 * @param {number} i
 * @returns {number}
 */
function exprEnd(src, i) {
	let depth = 0;
	for (let j = i; j < src.length; j++) {
		const skip = tsLiteralEnd(src, j);
		if (skip !== -1) {
			j = skip;
			continue;
		}
		const c = src[j];
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") {
			if (depth === 0) return j;
			depth--;
		} else if (depth === 0 && (c === ";" || c === ",")) return j;
		else if (depth === 0 && c === "\n" && !/^\s*[.?:&|+\-*/]/.test(src.slice(j + 1, j + 40))) return j;
	}
	return src.length;
}

/**
 * The string literals of `text`, in order, deduplicated.
 * @param {string} text
 * @returns {string[]}
 */
function literalsIn(text) {
	const out = [];
	for (const m of text.matchAll(/"([^"\\\n]*)"|'([^'\\\n]*)'/g)) {
		const v = m[1] ?? m[2];
		if (!out.includes(v)) out.push(v);
	}
	return out;
}

/**
 * Functions that check a transition in TypeScript before a write whose target is computed: a write
 * preceded by one of these in its function is checked against the machine even though its value is
 * dynamic.
 */
/**
 * Builders an insert's values are wrapped in that return their argument with other keys added and
 * none of the machines' columns: the census reads the object literal inside. Each is held to that at
 * scan time (`passThroughProblems`): a builder whose body names a `status` or `state` key stops being
 * read through, and the scan refuses.
 */
export const PASS_THROUGH_BUILDERS = { signedJob: "apps/console/lib/db/signed-job.ts" };

/**
 * The offset, within `arg`, of the object literal a pass-through builder call wraps — `arg` being
 * exactly `signedJob({ … })` — or -1.
 * @param {string} arg
 * @returns {number}
 */
function passThroughObject(arg) {
	const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\(\s*\{/.exec(arg);
	if (!m || !Object.hasOwn(PASS_THROUGH_BUILDERS, m[1])) return -1;
	const open = m[0].length - 1;
	const close = matchClose(arg, open);
	if (close === -1 || !/^\s*,?\s*\)\s*,?\s*$/.test(arg.slice(close + 1))) return -1;
	return open;
}

/**
 * Why a pass-through builder can no longer be read through: missing, or its body names a column a
 * machine is keyed on. [] when each is what PASS_THROUGH_BUILDERS says it is.
 * @param {import("./lib/tree.mjs").Tree} tree
 * @returns {string[]}
 */
export function passThroughProblems(tree) {
	const out = [];
	for (const [name, file] of Object.entries(PASS_THROUGH_BUILDERS)) {
		if (!tree.exists(file)) {
			out.push(`pass-through builder ${name}: ${file} is missing`);
			continue;
		}
		const src = stripComments(tree.read(file), false);
		const decl = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
		if (!decl) {
			out.push(`pass-through builder ${name}: ${file} no longer declares it`);
			continue;
		}
		const params = matchClose(src, decl.index + decl[0].length - 1);
		const open = params === -1 ? -1 : src.indexOf("{", params);
		const body = open === -1 ? "" : src.slice(open, matchClose(src, open) + 1);
		if (/\b(?:status|state)\s*:/.test(body)) out.push(`pass-through builder ${name} (${file}) writes a status/state key: it is no longer a pass-through`);
	}
	return out;
}

const CHECK_CALLS = ["assertTransition", "assertCaseTransition", "nextStatusAfterCustomerReply", "nextStatusAfterStaffReply", "componentTarget"];

// ── sites ───────────────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Site
 * @property {string} enum          the machine (STATE_MACHINES key)
 * @property {string} column        `table.column`, or `(writer)` for a writer call
 * @property {string} file
 * @property {string} fn            the enclosing function
 * @property {string} kind          update · insert · upsert · sql-update · sql-insert · sql-upsert ·
 *                                  call:<writer> · rpc:<sql function>
 * @property {string[]} to          target states read from the value ([] when DYNAMIC)
 * @property {string|null} dynamic  the value's text when it is not (only) literals of the enum
 * @property {string[]|null} from   from-states the guard names on the status column; null = unguarded
 * @property {string|null} event    the declared event a writer call names
 * @property {string} guard         the predicate text, squashed
 * @property {string[]} checkedBy   CHECK_CALLS called in the enclosing function before the write
 * @property {number} offset        for ordering within a file only; never rendered
 */

/**
 * The value of a column in a set/values object, read as targets.
 * @param {string} value
 * @param {string[]} states
 * @returns {{to: string[], dynamic: string|null}}
 */
function readValue(value, states) {
	const lits = literalsIn(value).filter((v) => states.includes(v));
	const exact = stringLiteral(value.replace(/\s+as\s+(?:const|[A-Za-z0-9_$.[\]"]+)$/, ""));
	if (exact !== null && states.includes(exact)) return { to: [exact], dynamic: null };
	if (lits.length > 0 && /^[\s\S]*\?[\s\S]*:[\s\S]*$/.test(value) && !/[A-Za-z_$][A-Za-z0-9_$]*\s*\(/.test(value.replace(/sql`[^`]*`/g, ""))) {
		return { to: lits.sort(byCodeUnit), dynamic: null };
	}
	const sqlCast = /^sql`\s*'([^']+)'(?:::[a-z_."]+)?\s*`$/.exec(value.trim());
	if (sqlCast && states.includes(sqlCast[1])) return { to: [sqlCast[1]], dynamic: null };
	return { to: lits.sort(byCodeUnit), dynamic: squash(value, 100) };
}

/**
 * A guard with the body of every same-file function it calls appended, when that body is a drizzle
 * predicate on the column: a predicate built by a local helper (`.where(stillClaimedBy(jobId,
 * runnerId))`, lib/jobs/fail-at-claim.ts) tests the status in the helper, not in the `.where(…)`
 * text. One level, the same file only: a helper imported from elsewhere still reads as unguarded.
 * @param {string} guard
 * @param {string} src
 * @param {string} column  the column's key, as drizzle names it
 * @returns {string}
 */
function withLocalGuards(guard, src, column) {
	let out = guard;
	const drizzleTest = new RegExp(`\\b(?:eq|ne|inArray|notInArray)\\(\\s*[A-Za-z0-9_$]+\\.${column}\\b`);
	for (const m of guard.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
		const decl = new RegExp(`\\bfunction\\s+${m[1].replace(/\$/g, "\\$")}\\s*\\(`).exec(src);
		if (!decl) continue;
		const params = matchClose(src, decl.index + decl[0].length - 1);
		if (params === -1) continue;
		const open = src.indexOf("{", params);
		const close = open === -1 ? -1 : matchClose(src, open);
		if (close === -1) continue;
		// Only a drizzle predicate on the column itself: a helper that builds raw SQL around the column
		// (`sql\`${slot.status} <> 'canceled'\``) is not read, because its literals are not a from-set.
		const body = src.slice(open + 1, close);
		if (drizzleTest.test(body)) out += ` ${body}`;
	}
	return out;
}

/**
 * From-states a guard names on the status column, or null when the guard does not test it.
 * @param {string} guard
 * @param {RegExp} colRef   matches a reference to the column in the guard
 * @param {string[]} states
 * @returns {string[]|null}
 */
function readFrom(guard, colRef, states, src = "", column = "status") {
	guard = withLocalGuards(guard, src, column);
	if (!colRef.test(guard)) return null;
	const lits = literalsIn(guard).filter((v) => states.includes(v));
	// A constant array the guard names (`inArray(jobs.status, [...CANCELLABLE])`), declared in the file.
	for (const m of guard.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
		const decl = new RegExp(`(?:const|let)\\s+${m[1].replace(/\$/g, "\\$")}\\b[^=\\n]*=\\s*\\[`).exec(src);
		if (!decl) continue;
		const open = decl.index + decl[0].length - 1;
		const close = matchClose(src, open);
		if (close === -1) continue;
		for (const v of literalsIn(src.slice(open, close + 1))) if (states.includes(v) && !lits.includes(v)) lits.push(v);
	}
	const negated = new RegExp(`(?:notInArray|\\bne)\\(\\s*[A-Za-z0-9_$]+\\.${column}\\b|\\b${column}\\s+NOT\\s+IN\\b|\\b${column}\\s*(?:<>|!=)`, "i").test(guard);
	if (negated) return states.filter((x) => !lits.includes(x));
	return lits.sort(byCodeUnit);
}

/**
 * The text of the call chain link `.name(` starting at or after `from`, if the next non-space
 * characters are exactly that link; its argument text and the index after it.
 * @param {string} src
 * @param {number} from
 * @param {string} name
 * @returns {{args: string, open: number, end: number}|null}
 */
function nextLink(src, from, name) {
	const re = new RegExp(`^\\s*\\.${name}\\(`);
	const m = re.exec(src.slice(from, from + 200));
	if (!m) return null;
	const open = from + m[0].length - 1;
	const close = matchClose(src, open);
	if (close === -1) return null;
	return { args: src.slice(open + 1, close), open, end: close + 1 };
}

/**
 * The object literal a `.set(<ident>)` names: the `const|let <ident> = {…}` declared in the file,
 * plus every `<ident>.<key> = <value>` assignment. Keyed entries only.
 * @param {string} src
 * @param {string} ident
 * @returns {{key: string, value: string}[]}
 */
function objectOfIdent(src, ident, before = src.length) {
	const out = [];
	const id = ident.replace(/\$/g, "\\$");
	const head = src.slice(0, before);
	// The nearest declaration before the use, then the assignments between it and the use.
	let declAt = -1;
	let declOpen = -1;
	for (const m of head.matchAll(new RegExp(`(?:const|let|var)\\s+${id}\\b[^=\\n]*=\\s*(\\{)?`, "g"))) {
		declAt = m.index ?? 0;
		declOpen = m[1] ? declAt + m[0].length - 1 : -1;
	}
	if (declAt === -1) return out;
	if (declOpen !== -1) {
		try {
			for (const e of objectEntries(src, declOpen)) if (e.key !== null) out.push({ key: e.key, value: e.value });
		} catch {
			// not a plain object literal: nothing read from it
		}
	}
	const assign = new RegExp(`\\b${id}\\.([A-Za-z0-9_$]+)\\s*=(?!=)\\s*([^;\\n]+)`, "g");
	for (const m of head.slice(declAt).matchAll(assign)) out.push({ key: m[1], value: m[2].trim() });
	return out;
}

/**
 * Every write site in one file.
 * @param {string} file
 * @param {string} raw
 * @param {{columns: Column[], enums: Map<string, {name: string, values: string[]}>, enumKey: (name: string) => string|null, sqlWriters: Map<string, Set<string>>}} ctx
 * @returns {Site[]}
 */
function sitesInFile(file, raw, ctx) {
	const sqlFile = file.endsWith(".sql");
	const src = stripComments(raw, sqlFile);
	/** @type {Site[]} */
	const out = [];
	const statesOf = (enumName) => [...ctx.enums.values()].find((e) => e.name === enumName)?.values ?? [];
	const byVar = new Map();
	const byTable = new Map();
	for (const c of ctx.columns) {
		if (!byVar.has(c.tableVar)) byVar.set(c.tableVar, []);
		byVar.get(c.tableVar).push(c);
		if (!byTable.has(c.table)) byTable.set(c.table, []);
		byTable.get(c.table).push(c);
	}
	const push = (/** @type {Column} */ c, /** @type {Partial<Site>} */ s, /** @type {number} */ at) => {
		const key = ctx.enumKey(c.enum);
		if (key === null) return;
		const enc = enclosing(raw, at, sqlFile);
		const body = raw.slice(enc.at, at);
		out.push({
			enum: key,
			column: `${c.table}.${c.column}`,
			file,
			fn: enc.name,
			checkedBy: CHECK_CALLS.filter((f) => body.includes(`${f}(`)),
			kind: s.kind ?? "update",
			to: s.to ?? [],
			dynamic: s.dynamic ?? null,
			from: s.from ?? null,
			event: null,
			guard: s.guard ?? "",
			offset: at,
			...(s.wrapperOf ? { wrapperOf: s.wrapperOf } : {}),
		});
	};

	if (!sqlFile) {
		// drizzle .update(<table>).set(…)[.where(…)]
		for (const m of src.matchAll(/\.update\(\s*(?:[A-Za-z0-9_$]+\.)?([A-Za-z0-9_$]+)\s*\)/g)) {
			const cols = byVar.get(m[1]);
			if (!cols) continue;
			const at = (m.index ?? 0) + m[0].length;
			const set = nextLink(src, at, "set");
			if (!set) continue;
			const where = nextLink(src, set.end, "where");
			const guard = where ? squash(where.args) : "";
			const arg = set.args.trim();
			/** @type {{key: string, value: string}[]} */
			let entries = [];
			/** @type {string[]} spread / passed-in objects the set is built from */
			const spreads = [];
			if (arg.startsWith("{")) {
				const o = set.open + 1 + set.args.indexOf("{");
				try {
					for (const e of objectEntries(src, o)) {
						if (e.key !== null) entries.push({ key: e.key, value: e.value });
						else if (e.spread !== null) spreads.push(e.spread);
					}
				} catch {
					entries = [];
				}
			} else if (/^[A-Za-z0-9_$]+$/.test(arg)) {
				entries = objectOfIdent(src, arg, m.index ?? 0);
				if (entries.length === 0) spreads.push(arg);
			}
			for (const sp of [...spreads]) {
				const resolved = objectOfIdent(src, sp, m.index ?? 0);
				if (resolved.length > 0) {
					entries.push(...resolved);
					spreads.splice(spreads.indexOf(sp), 1);
				}
			}
			for (const c of cols) {
				const states = statesOf(c.enum);
				const colRef = new RegExp(`\\b${m[1]}\\.${c.key}\\b|"${c.column}"|\\b${c.column}\\s*(?:=|IN|<>|!=)`);
				const mine = entries.filter((x) => x.key === c.key);
				for (const e of mine) {
					push(c, { kind: "update", ...readValue(e.value, states), from: readFrom(guard, colRef, states, src, c.key), guard }, m.index ?? 0);
				}
				// A set built from an object passed in: a POTENTIAL write here; its callers are read below.
				if (mine.length === 0) {
					for (const sp of spreads) {
						push(c, { kind: "update", to: [], dynamic: `\`${sp}\` passed in (see via:<fn> sites)`, from: readFrom(guard, colRef, states, src, c.key), guard, wrapperOf: sp }, m.index ?? 0);
					}
				}
			}
		}
		// drizzle .insert(<table>).values(…)[.onConflictDoUpdate({ set: {…} })]
		for (const m of src.matchAll(/\.insert\(\s*(?:[A-Za-z0-9_$]+\.)?([A-Za-z0-9_$]+)\s*\)/g)) {
			const cols = byVar.get(m[1]);
			if (!cols) continue;
			const at = (m.index ?? 0) + m[0].length;
			const values = nextLink(src, at, "values");
			if (!values) continue;
			const arg = values.args.trim();
			/** @type {{key: string, value: string}[]} */
			let entries = [];
			let opaque = false;
			/** @type {string|null} */
			let passedIn = null;
			/** @type {string[]} identifier spreads of the inserted object (`{ ...values, k: v }`) */
			let spreadIdents = [];
			/** @type {string[]} other spread text (`...(cond ? { k: v } : {})`) */
			let spreadText = [];
			const through = passThroughObject(arg);
			if (through !== -1 || (arg.startsWith("{") && matchClose(arg, 0) === arg.length - 1)) {
				// One object literal, bare or inside a pass-through builder (`signedJob({ … })`).
				const abs = values.open + 1 + values.args.indexOf(arg) + (through === -1 ? 0 : through);
				try {
					for (const e of objectEntries(src, abs)) {
						if (e.key !== null) entries.push({ key: e.key, value: e.value });
						else if (e.spread !== null) spreadIdents.push(e.spread);
						else spreadText.push(e.value);
					}
				} catch {
					opaque = true;
				}
				// A spread of an object built in this file is read as that object.
				for (const sp of [...spreadIdents]) {
					const resolved = objectOfIdent(src, sp, m.index ?? 0);
					if (resolved.length > 0) {
						entries.push(...resolved);
						spreadIdents = spreadIdents.filter((x) => x !== sp);
					}
				}
			} else if (arg.startsWith("{") || arg.startsWith("[")) {
				for (const om of arg.matchAll(/\{/g)) {
					// only the top-level object literals of the argument
					const abs = values.open + 1 + values.args.indexOf(arg) + (om.index ?? 0);
					const depthBefore = arg.slice(0, om.index).split("{").length - arg.slice(0, om.index).split("}").length;
					if (depthBefore !== 0) continue;
					try {
						entries.push(...objectEntries(src, abs).filter((e) => e.key !== null).map((e) => ({ key: /** @type {string} */ (e.key), value: e.value })));
					} catch {
						opaque = true;
					}
				}
				if (arg.startsWith("[") && entries.length === 0) opaque = true;
			} else if (/^[A-Za-z0-9_$]+$/.test(arg)) {
				entries = objectOfIdent(src, arg, m.index ?? 0);
				if (entries.length === 0) passedIn = arg;
			} else {
				opaque = true;
			}
			// `.values(list.map((x) => ({ … })))`: the object each element is built from.
			if (opaque) {
				const argAt = values.open + 1 + values.args.indexOf(arg);
				for (const am of arg.matchAll(/=>\s*\(\s*\{/g)) {
					const abs = argAt + (am.index ?? 0) + am[0].length - 1;
					try {
						const found = objectEntries(src, abs).filter((e) => e.key !== null || e.spread !== null);
						if (found.some((e) => e.spread !== null)) continue;
						entries.push(...found.map((e) => ({ key: /** @type {string} */ (e.key), value: e.value })));
						opaque = false;
					} catch {
						// not an object literal
					}
				}
			}
			const hasSpread = /\.\.\.(?![^{]*\})/.test(opaque ? arg : "") || entries.length === 0 && /\.\.\./.test(arg);
			for (const c of cols) {
				const states = statesOf(c.enum);
				const mine = entries.filter((x) => x.key === c.key);
				const spreadNames = spreadText.some((t) => new RegExp(`\\b${c.key}\\b`).test(t));
				if (mine.length > 0) {
					const vals = mine.map((x) => readValue(x.value, states));
					const to = [...new Set(vals.flatMap((v) => v.to))].sort(byCodeUnit);
					const dyn = vals.find((v) => v.dynamic !== null)?.dynamic ?? null;
					push(c, { kind: "insert", to, dynamic: dyn }, m.index ?? 0);
				} else if (spreadIdents.length === 1 && !spreadNames) {
					// `{ ...values, k: v }`: the column comes from the spread object, which the caller passes.
					push(c, { kind: "insert", to: [], dynamic: `\`${spreadIdents[0]}\` passed in (see via:<fn> sites)`, wrapperOf: spreadIdents[0] }, m.index ?? 0);
				} else if (spreadIdents.length > 1 || spreadNames) {
					push(c, { kind: "insert", to: [], dynamic: `values built elsewhere (${squash(arg, 60)})` }, m.index ?? 0);
				} else if (passedIn !== null) {
					push(c, { kind: "insert", to: [], dynamic: `\`${passedIn}\` passed in (see via:<fn> sites)`, wrapperOf: passedIn }, m.index ?? 0);
				} else if (opaque || hasSpread) {
					push(c, { kind: "insert", to: [], dynamic: `values built elsewhere (${squash(arg, 60)})` }, m.index ?? 0);
				} else {
					push(c, { kind: "insert", to: c.defaultValue ? [c.defaultValue] : [], dynamic: c.defaultValue ? null : "no value and no default" }, m.index ?? 0);
				}
			}
			// onConflictDoUpdate({ …, set: { … } }) further down the same chain
			let cursor = values.end;
			for (let hop = 0; hop < 4; hop++) {
				const link = /^\s*\.([A-Za-z]+)\(/.exec(src.slice(cursor, cursor + 200));
				if (!link) break;
				const open = cursor + link[0].length - 1;
				const close = matchClose(src, open);
				if (close === -1) break;
				if (link[1] === "onConflictDoUpdate") {
					const inner = src.slice(open + 1, close);
					const setAt = /\bset\s*:\s*\{/.exec(inner);
					if (setAt) {
						const o = open + 1 + setAt.index + setAt[0].length - 1;
						const setEntries = objectEntries(src, o).filter((e) => e.key !== null);
						const whereAt = /\b(?:where|setWhere)\s*:\s*/.exec(inner);
						const guard = whereAt ? squash(inner.slice(whereAt.index + whereAt[0].length)) : "";
						for (const c of cols) {
							const states = statesOf(c.enum);
							const colRef = new RegExp(`\\b${m[1]}\\.${c.key}\\b|"${c.column}"`);
							for (const e of setEntries.filter((x) => x.key === c.key)) {
								push(c, { kind: "upsert", ...readValue(e.value, states), from: readFrom(guard, colRef, states, src, c.key), guard }, m.index ?? 0);
							}
						}
					}
				}
				cursor = close + 1;
			}
		}
	}

	// SQL: UPDATE <table> [AS a] SET … [WHERE …], in .sql files and in TypeScript templates.
	const stop = /\b(?:WHERE|FROM|RETURNING)\b|;|\$\$|`/i;
	for (const m of src.matchAll(/\bUPDATE\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?(?:\s+(?:AS\s+)?([a-z][a-z0-9_]*))?\s+SET\s+/gi)) {
		const table = m[1].toLowerCase();
		if (table === "set") continue;
		const cols = byTable.get(table);
		if (!cols) continue;
		const alias = m[2] && m[2].toLowerCase() !== "set" ? m[2] : null;
		const bodyStart = (m.index ?? 0) + m[0].length;
		const setList = topLevelUntil(src, bodyStart, stop);
		const afterSet = bodyStart + setList.length;
		let guard = "";
		const rest = src.slice(afterSet, afterSet + 4000);
		const fromWhere = /^\s*(?:FROM\b[\s\S]*?)?\bWHERE\b/i.exec(rest);
		if (fromWhere) guard = squash(topLevelUntil(src, afterSet + fromWhere[0].length, /\bRETURNING\b|;|\$\$|`|\)\s*(?:,|SELECT\b|$)/i));
		for (const c of cols) {
			const states = statesOf(c.enum);
			const assign = new RegExp(`(?:^|,)\\s*(?:${alias ? `${alias}\\.` : ""})?"?${c.column}"?\\s*=\\s*`, "i");
			for (const part of splitTopLevelSql(setList)) {
				const a = assign.exec(`,${part}`);
				if (!a) continue;
				const value = `,${part}`.slice(a.index + a[0].length);
				const colRef = new RegExp(`(?:\\b[a-z]+\\.)?\\b${c.column}\\b\\s*(?:=|IN|<>|!=|NOT|::|\\)?\\s*=\\s*ANY)`, "i");
				push(c, { kind: "sql-update", ...readSqlValue(value, states), from: readFrom(guard.replace(/"/g, "'"), colRef, states, src, c.column), guard }, m.index ?? 0);
			}
		}
	}
	// SQL: INSERT INTO <table> (cols) VALUES (…) / SELECT …, and ON CONFLICT … DO UPDATE SET col = …
	for (const m of src.matchAll(/\bINSERT\s+INTO\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*(?:AS\s+[a-z_]+\s*)?\(/gi)) {
		const table = m[1].toLowerCase();
		const cols = byTable.get(table);
		if (!cols) continue;
		const open = (m.index ?? 0) + m[0].length - 1;
		const close = matchClose(src, open);
		if (close === -1) continue;
		const names = src.slice(open + 1, close).split(",").map((s) => s.trim().replace(/"/g, "").toLowerCase());
		const tail = src.slice(close + 1, close + 4000);
		const vm = /^\s*VALUES\s*\(/i.exec(tail);
		let tuple = null;
		if (vm) {
			const vOpen = close + 1 + vm[0].length - 1;
			const vClose = matchClose(src, vOpen);
			if (vClose !== -1) tuple = splitTopLevelSql(src.slice(vOpen + 1, vClose));
		}
		for (const c of cols) {
			const states = statesOf(c.enum);
			const idx = names.indexOf(c.column);
			if (idx === -1) {
				push(c, { kind: "sql-insert", to: c.defaultValue ? [c.defaultValue] : [], dynamic: c.defaultValue ? null : "no value and no default" }, m.index ?? 0);
			} else if (tuple && tuple[idx] !== undefined) {
				push(c, { kind: "sql-insert", ...readSqlValue(tuple[idx], states) }, m.index ?? 0);
			} else {
				push(c, { kind: "sql-insert", to: [], dynamic: "INSERT … SELECT" }, m.index ?? 0);
			}
		}
		const conflict = /^[\s\S]*?\bON\s+CONFLICT\b[\s\S]*?\bDO\s+UPDATE\s+SET\s+/i.exec(src.slice(close + 1, close + 4000));
		if (conflict && !/\bINSERT\s+INTO\b|\$\$|`/.test(conflict[0])) {
			const start = close + 1 + conflict[0].length;
			const setList = topLevelUntil(src, start, stop);
			for (const c of cols) {
				const states = statesOf(c.enum);
				for (const part of splitTopLevelSql(setList)) {
					const a = new RegExp(`^\\s*"?${c.column}"?\\s*=\\s*`, "i").exec(part);
					if (!a) continue;
					push(c, { kind: "sql-upsert", ...readSqlValue(part.slice(a[0].length), states) }, m.index ?? 0);
				}
			}
		}
	}
	return out;
}

/**
 * The text from `from` up to (not including) the first top-level match of `stop`.
 * @param {string} src
 * @param {number} from
 * @param {RegExp} stop
 * @returns {string}
 */
function topLevelUntil(src, from, stop) {
	let depth = 0;
	for (let i = from; i < src.length; i++) {
		const c = src[i];
		if (c === "'") {
			const j = src.indexOf("'", i + 1);
			if (j === -1) return src.slice(from);
			i = j;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") {
			if (depth === 0) return src.slice(from, i);
			depth--;
		} else if (depth === 0 && c === "$" && src[i + 1] === "{") {
			const close = matchClose(src, i + 1);
			if (close !== -1) {
				i = close;
				continue;
			}
		} else if (depth === 0 && stop.test(src.slice(i, i + 12)) && stop.exec(src.slice(i, i + 12))?.index === 0) {
			return src.slice(from, i);
		}
	}
	return src.slice(from);
}

/**
 * SQL text split on top-level commas.
 * @param {string} text
 * @returns {string[]}
 */
function splitTopLevelSql(text) {
	const parts = [];
	let depth = 0;
	let buf = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "'") {
			const j = text.indexOf("'", i + 1);
			buf += text.slice(i, j === -1 ? text.length : j + 1);
			i = j === -1 ? text.length : j;
			continue;
		}
		if (c === "$" && text[i + 1] === "{") {
			const close = matchClose(text, i + 1);
			if (close !== -1) {
				buf += text.slice(i, close + 1);
				i = close;
				continue;
			}
		}
		if (c === '"' || c === "`") {
			const j = text.indexOf(c, i + 1);
			buf += text.slice(i, j === -1 ? text.length : j + 1);
			i = j === -1 ? text.length : j;
			continue;
		}
		if (c === "(" || c === "{" || c === "[") depth++;
		if (c === ")" || c === "}" || c === "]") depth--;
		if (c === "," && depth === 0) {
			parts.push(buf.trim());
			buf = "";
			continue;
		}
		buf += c;
	}
	if (buf.trim() !== "") parts.push(buf.trim());
	return parts;
}

/**
 * A SQL value read as targets: `'X'`, `'X'::enum`, a CASE of them, or DYNAMIC.
 * @param {string} value
 * @param {string[]} states
 * @returns {{to: string[], dynamic: string|null}}
 */
function readSqlValue(value, states) {
	const v = value.trim();
	const lit = /^'([^']+)'(?:::[a-z_."]+)?$/i.exec(v);
	if (lit && states.includes(lit[1])) return { to: [lit[1]], dynamic: null };
	const lits = literalsIn(v).filter((x) => states.includes(x)).sort(byCodeUnit);
	if (/^CASE\b/i.test(v) && lits.length > 0 && !/\bp_[a-z_]+\b|\$\{/.test(v.replace(/WHEN[\s\S]*?THEN/gi, ""))) return { to: lits, dynamic: null };
	return { to: lits, dynamic: squash(v, 100) };
}

/**
 * The calls of `callee` in `src`, with their top-level arguments.
 * @param {string} src
 * @param {string} callee
 * @returns {{at: number, args: string[]}[]}
 */
function callsOf(src, callee) {
	const out = [];
	for (const m of src.matchAll(new RegExp(`(?<![A-Za-z0-9_$.])${callee}\\(`, "g"))) {
		const open = (m.index ?? 0) + m[0].length - 1;
		// a declaration, not a call
		if (/function\s*$/.test(src.slice(Math.max(0, (m.index ?? 0) - 20), m.index))) continue;
		const close = matchClose(src, open);
		if (close === -1) continue;
		out.push({ at: m.index ?? 0, args: splitTopLevelSql(src.slice(open + 1, close)) });
	}
	return out;
}

// ── the census ──────────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Census
 * @property {Array<{key: string, name: string, enum: string, states: string[], terminal: string[], columns: string[], declared: string|null, sites: Array<Site & {verdict: string, id: string}>}>} machines
 * @property {string[]} outside     status/state enums in the scanned schema with no inventory row
 * @property {{files: number, columns: number, sites: number}} counts
 */

/**
 * The census of the tree at `root`.
 * @param {import("./lib/tree.mjs").Tree} tree
 * @param {{floors?: Partial<typeof FLOORS>, declared?: DeclaredMachine[], escapes?: typeof ESCAPES}} [opts]
 * @returns {Census}
 */
export function buildCensus(tree, opts = {}) {
	const floors = { ...FLOORS, ...(opts.floors ?? {}) };
	const declared = opts.declared ?? DECLARED;
	const escapes = opts.escapes ?? ESCAPES;
	const { enums, columns } = readSchema(tree);
	const machineKeys = Object.keys(STATE_MACHINES);
	/** @param {string} name */
	const enumKey = (name) => {
		if (machineKeys.includes(name)) return name;
		if (machineKeys.includes(`pkg:${name}`)) return `pkg:${name}`;
		return null;
	};
	const files = SCAN_DIRS.flatMap((d) => tree.list(d, scannable));
	// A pass-through builder is read through only while it is one; a tree that never calls it (the
	// fixtures) has nothing to read through.
	const called = Object.keys(PASS_THROUGH_BUILDERS).filter((name) => files.some((f) => !f.endsWith(".sql") && tree.read(f).includes(`${name}(`)));
	const through = passThroughProblems(tree).filter((p) => called.some((name) => p.startsWith(`pass-through builder ${name}`)));
	if (through.length > 0) throw new Refusal(through.join("\n"));
	if (files.length < floors.files) throw new Refusal(`scanned ${files.length} source files, under the floor of ${floors.files}: the scan read too little to be a census`);
	const machineCols = columns.filter((c) => enumKey(c.enum) !== null);
	if (machineCols.length < floors.columns) throw new Refusal(`found ${machineCols.length} machine-typed columns, under the floor of ${floors.columns}: the schema parse is broken`);

	/** @type {Site[]} */
	const sites = [];
	const ctx = { columns: machineCols, enums, enumKey, sqlWriters: new Map() };
	for (const file of files) {
		const raw = tree.read(file);
		if (!/\b(?:update|insert|UPDATE|INSERT|transitionEnv|setEnvStatus)\b/.test(raw)) continue;
		sites.push(...sitesInFile(file, raw, ctx));
	}

	// SQL functions that write a machine, and every TypeScript call of them (the RPC entry points).
	/** @type {Map<string, Map<string, string>>} fn → "enum|column" → enum */
	const sqlWriters = new Map();
	for (const s of sites) {
		if (!s.file.endsWith(".sql") || s.fn === "<module>") continue;
		if (!sqlWriters.has(s.fn)) sqlWriters.set(s.fn, new Map());
		sqlWriters.get(s.fn)?.set(`${s.enum}|${s.column}`, s.enum);
	}
	for (const file of files) {
		if (file.endsWith(".sql")) continue;
		const raw = tree.read(file);
		const src = stripComments(raw, false);
		for (const [fn, targets] of sqlWriters) {
			if (!src.includes(fn)) continue;
			for (const m of src.matchAll(new RegExp(`(?<![A-Za-z0-9_.])(?:public\\.)?${fn}\\s*\\(`, "g"))) {
				for (const [pair, key] of [...targets].sort((a, b) => byCodeUnit(a[0], b[0]))) {
					const column = pair.slice(pair.indexOf("|") + 1);
					sites.push({ enum: key, column, file, fn: enclosingFunction(raw, m.index ?? 0, false), kind: `rpc:${fn}`, to: [], dynamic: null, from: null, event: null, guard: "", checkedBy: [], offset: m.index ?? 0 });
				}
			}
		}
	}

	// Wrappers: a function whose `.set(…)` is built from an object its CALLER passes (a repository's
	// `updateX(tx, id, patch)`). Each call passing an object literal that carries the column is a site.
	/** @type {Map<string, Site[]>} */
	const wrappers = new Map();
	for (const s of sites) {
		if (!("wrapperOf" in s) || s.fn === "<module>" || s.fn.length < 4) continue;
		if (!wrappers.has(s.fn)) wrappers.set(s.fn, []);
		wrappers.get(s.fn)?.push(s);
	}
	for (const file of files) {
		if (file.endsWith(".sql")) continue;
		const raw = tree.read(file);
		const src = stripComments(raw, false);
		for (const [fn, inner] of wrappers) {
			if (!src.includes(`${fn}(`)) continue;
			for (const call of callsOf(src, fn)) {
				// Object literals passed, bare or inside a pass-through builder (`signedJob({ … })`).
				const objects = call.args.flatMap((a) => {
					const t = a.trim();
					if (t.startsWith("{")) return [t];
					const off = passThroughObject(t);
					return off === -1 ? [] : [t.slice(off, matchClose(t, off) + 1)];
				});
				for (const w of inner) {
					const col = machineCols.find((c) => `${c.table}.${c.column}` === w.column);
					if (!col) continue;
					const states = stateValues(enums, w.enum);
					for (const o of objects) {
						let found = [];
						try {
							found = objectEntries(o.trim(), 0).filter((e) => e.key === col.key);
						} catch {
							found = [];
						}
						for (const e of found) {
							sites.push({ enum: w.enum, column: w.column, file, fn: enclosingFunction(raw, call.at, false), kind: `${w.kind === "insert" ? "via-insert" : "via"}:${fn}`, ...readValue(e.value, states), from: w.from, event: null, guard: w.guard, checkedBy: [], offset: call.at });
						}
					}
				}
			}
		}
	}

	// Writer calls of declared machines.
	for (const d of declared) {
		for (const w of d.writers) {
			for (const file of files) {
				if (file.endsWith(".sql")) continue;
				const raw = tree.read(file);
				if (!raw.includes(`${w.callee}(`)) continue;
				const src = stripComments(raw, false);
				for (const call of callsOf(src, w.callee)) {
					const fn = enclosingFunction(raw, call.at, false);
					/** @type {Site} */
					const site = { enum: d.enum, column: `(${w.callee})`, file, fn, kind: `call:${w.callee}`, to: [], dynamic: null, from: null, event: null, guard: "", checkedBy: [], offset: call.at };
					if (w.event !== undefined) {
						const ev = call.args[w.event] === undefined ? null : stringLiteral(call.args[w.event]);
						if (ev === null) site.dynamic = `event ${squash(call.args[w.event] ?? "(missing)", 60)}`;
						site.event = ev;
					}
					if (w.from !== undefined && w.to !== undefined) {
						const fromArg = call.args[w.from] ?? "";
						const toArg = call.args[w.to] ?? "";
						const states = stateValues(enums, d.enum);
						const fromLits = literalsIn(fromArg).filter((v) => states.includes(v));
						const toLit = stringLiteral(toArg);
						site.from = fromLits.length > 0 && /^\[/.test(fromArg.trim()) ? fromLits.sort(byCodeUnit) : null;
						if (toLit !== null && states.includes(toLit)) site.to = [toLit];
						else site.dynamic = squash(`from ${fromArg} to ${toArg}`, 100);
					}
					sites.push(site);
				}
			}
		}
	}

	// Group, verdict, name.
	const outMachines = [];
	for (const key of machineKeys) {
		const decl = STATE_MACHINES[key];
		const enumName = key.replace(/^(?:pkg|ts):/, "");
		const states = key.startsWith("ts:") ? [] : stateValues(enums, key);
		const d = declared.find((x) => x.enum === key) ?? null;
		const table = d ? readDeclaredTable(tree, d) : null;
		const mine = sites
			.filter((s) => s.enum === key)
			.sort((a, b) => byCodeUnit(a.file, b.file) || a.offset - b.offset || byCodeUnit(a.column, b.column) || byCodeUnit(a.kind, b.kind));
		/** @type {Map<string, number>} */
		const ordinals = new Map();
		const named = mine.map((s) => {
			const base = `${s.file} › ${s.fn}`;
			const n = (ordinals.get(base) ?? 0) + 1;
			ordinals.set(base, n);
			const r = d && table ? resolveTableRef(s, d, table) : s;
			const verdict = d && table ? verdictOf(r, d, table, escapes[key] ?? {}) : "—";
			return { ...r, id: n === 1 ? base : `${base} #${n}`, verdict };
		});
		outMachines.push({
			key,
			name: decl.name,
			enum: enumName,
			states,
			terminal: decl.terminal,
			columns: [...new Set(machineCols.filter((c) => enumKey(c.enum) === key).map((c) => `${c.table}.${c.column}`))].sort(byCodeUnit),
			declared: d ? `${d.table.file} (${d.table.marker})` : decl.declared ? `${decl.declared.file} (${decl.declared.marker})` : null,
			table,
			sites: named,
		});
	}
	if (outMachines.length < floors.machines) throw new Refusal(`read ${outMachines.length} machines, under the floor of ${floors.machines}`);
	const total = outMachines.reduce((n, m) => n + m.sites.length, 0);
	if (total < floors.sites) throw new Refusal(`found ${total} write sites, under the floor of ${floors.sites}: a parser stopped matching`);

	const outside = [...enums.values()]
		.filter((e) => /status|state/.test(e.name) && enumKey(e.name) === null)
		.map((e) => `${e.name} (${e.file})`)
		.sort(byCodeUnit);
	return { machines: outMachines, outside: [...new Set(outside)], counts: { files: files.length, columns: machineCols.length, sites: total } };
}

/**
 * @param {Map<string, {name: string, values: string[]}>} enums
 * @param {string} key
 * @returns {string[]}
 */
function stateValues(enums, key) {
	const name = key.replace(/^pkg:/, "");
	return [...enums.values()].find((e) => e.name === name)?.values ?? [];
}

/**
 * The declared event table `{ event: { from: [...], to: "X" } }` at `d.table`.
 * @param {import("./lib/tree.mjs").Tree} tree
 * @param {DeclaredMachine} d
 * @returns {Record<string, {from: string[], to: string}>}
 */
export function readDeclaredTable(tree, d) {
	if (!tree.exists(d.table.file)) throw new Refusal(`${d.enum}: the declared table file ${d.table.file} is missing`);
	const src = tree.read(d.table.file);
	const at = exportConstValue(src, d.table.marker);
	if (at === -1) throw new Refusal(`${d.enum}: ${d.table.file} no longer declares ${d.table.marker}`);
	const open = src.indexOf("{", at);
	/** @type {Record<string, {from: string[], to: string}>} */
	const table = {};
	for (const e of objectEntries(src, open)) {
		if (e.key === null) continue;
		const inner = e.value.indexOf("{");
		if (inner === -1) continue;
		const entries = objectEntries(e.value, inner);
		const from = entries.find((x) => x.key === "from");
		const to = entries.find((x) => x.key === "to");
		if (!from || !to) throw new Refusal(`${d.enum}: event ${e.key} has no from/to`);
		const toLit = stringLiteral(to.value);
		if (toLit === null) throw new Refusal(`${d.enum}: event ${e.key}'s "to" is not a literal`);
		table[e.key] = { from: stringArray(from.value, from.value.indexOf("[")), to: toLit };
	}
	if (Object.keys(table).length === 0) throw new Refusal(`${d.enum}: ${d.table.marker} declares no events`);
	return table;
}

/**
 * A drizzle write that names its event through the declared table — `.set({ status: JOB_EVENTS.cancel.to })`
 * under `.where(… inArray(jobs.status, [...JOB_EVENTS.cancel.from]))` — read as that event, with the
 * event's from-set and target. A write that names one event's `to` without the SAME event's `from` in
 * its guard is marked (`tableRef`) and is UNDECLARED: the target alone does not say where it may move from.
 * @param {Site & {wrapperOf?: string}} s
 * @param {DeclaredMachine} d
 * @param {Record<string, {from: string[], to: string}>} table
 * @returns {Site & {wrapperOf?: string, tableRef?: string}}
 */
function resolveTableRef(s, d, table) {
	if (s.kind.startsWith("call:") || s.dynamic === null) return s;
	const m = new RegExp(`^${d.table.marker}\\.([A-Za-z0-9_$]+)\\.to$`).exec(s.dynamic);
	if (!m) return s;
	const ev = m[1];
	const t = table[ev];
	if (!t) return { ...s, tableRef: `no event ${ev}` };
	if (!s.guard.includes(`${d.table.marker}.${ev}.from`)) return { ...s, tableRef: `${ev}'s target without its from-set in the guard` };
	return { ...s, event: ev, to: [t.to], from: [...t.from].sort(byCodeUnit), dynamic: null };
}

/**
 * Whether a site of a declared machine is one of its events.
 * @param {Site} s
 * @param {DeclaredMachine} d
 * @param {Record<string, {from: string[], to: string}>} table
 * @param {Record<string, string>} escapes
 * @returns {string}
 */
function verdictOf(s, d, table, escapes) {
	const reason = escapes[`${s.file} › ${s.fn}`];
	if (reason) return "ESCAPE";
	if (!s.kind.startsWith("call:") && s.event !== null) return s.event in table ? `event ${s.event}` : `UNDECLARED (no event ${s.event})`;
	if (s.tableRef) return `UNDECLARED (${s.tableRef})`;
	if (s.wrapperOf && d.columns.includes(s.column)) return "wrapper (its callers are the sites)";
	if (s.kind.startsWith("call:")) {
		if (s.event !== null) return s.event in table ? `event ${s.event}` : `UNDECLARED (no event ${s.event})`;
		if (s.dynamic !== null && s.dynamic.startsWith("event ")) return "event (dynamic: checked by the type)";
		if (s.to.length === 1 && s.from) {
			const hit = Object.entries(table).find(([, t]) => t.to === s.to[0] && s.from?.every((f) => t.from.includes(f)));
			return hit ? `event ${hit[0]}` : "UNDECLARED (from/to is no event)";
		}
		return "UNDECLARED (dynamic from/to)";
	}
	if (!d.columns.includes(s.column)) return "other column";
	if (s.kind.startsWith("rpc:")) return d.casFunctions.includes(s.kind.slice(4)) ? "CAS entry" : "UNDECLARED (rpc)";
	if (s.file.endsWith(".sql") && d.casFunctions.includes(s.fn)) return "CAS";
	if (s.kind.includes("insert")) {
		return s.to.length > 0 && s.dynamic === null && s.to.every((t) => d.initial.includes(t)) ? "initial" : "UNDECLARED (insert)";
	}
	const checked = s.checkedBy.filter((f) => d.checks.includes(f));
	if (s.dynamic !== null && checked.length > 0) return `checked by ${checked.join(", ")}`;
	if (s.to.length > 0 && s.dynamic === null) {
		// An UNGUARDED write moves the row from any state, so it is an event only when that event fires
		// from every state the table knows (the component machine's events do: its guard is the
		// environment's CAS, not its own column). Every target the write names must be some event's.
		const every = [...new Set(Object.values(table).flatMap((t) => [...t.from, t.to]))];
		const events = Object.entries(table).filter(
			([, t]) => s.to.includes(t.to) && (s.from === null ? every.every((x) => t.from.includes(x)) : s.from.every((f) => t.from.includes(f))),
		);
		if (events.length > 0 && s.to.every((x) => events.some(([, t]) => t.to === x))) return `event ${events.map(([k]) => k).join("|")}`;
	}
	return "UNDECLARED";
}

/**
 * The undeclared write sites of the declared machines.
 * @param {Census} census
 * @returns {string[]}
 */
export function undeclared(census) {
	return census.machines.flatMap((m) => m.sites.filter((s) => s.verdict.startsWith("UNDECLARED")).map((s) => `${m.key}: ${s.id} (${s.column}, ${s.kind}) — ${s.verdict}`));
}

// ── render ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Markdown-safe cell text.
 * @param {string} t
 * @returns {string}
 */
function cell(t) {
	return t.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/**
 * The census as the committed page.
 * @param {Census} census
 * @returns {string}
 */
export function render(census) {
	const L = [];
	L.push("<!-- GENERATED by scripts/exercise/state-census.mjs. Do not edit by hand: run `node scripts/exercise/state-census.mjs --write`. -->");
	L.push("");
	L.push("# State machines: the write-site census");
	L.push("");
	L.push("Every place the product writes a status or state column, read from the code (PX-L5, #9383; spec §4.4).");
	L.push("Generated, deterministic, and checked on every PR by `apps/console/tests/exercise/state/census.test.ts`:");
	L.push("a stale page fails, and so does a write to a **declared** machine that is not one of its table's events.");
	L.push("");
	L.push("## How to read it");
	L.push("");
	L.push("- **Site** is `file › enclosing function`, with `#n` when one function writes the column more than once.");
	L.push("  No line numbers, so the page only moves when a write moves.");
	L.push("- **Kind**: `update`/`insert`/`upsert` are drizzle; `sql-*` are SQL (programmables.sql or a `sql` template);");
	L.push("  `call:<fn>` is a call of a declared machine's writer; `rpc:<fn>` is a TypeScript call of a SQL function");
	L.push("  that writes the column.");
	L.push("- **To** is the target state(s) the value names. **Dynamic** is quoted when the value is not only literals.");
	L.push("- **From** is the set of states the guard names on the status column. `unguarded` means the write's");
	L.push("  predicate does not test the status at all: the write moves the row from *any* state. For an implicit");
	L.push("  machine, the from → to pairs of its sites are its transition table.");
	L.push("- **Verdict** (declared machines only): `event X` · `initial` · `CAS` / `CAS entry` (the function the table");
	L.push("  drives) · `ESCAPE` (named in `ESCAPES` with its reason) · `other column` · `UNDECLARED`, which fails the check.");
	L.push("");
	L.push("Scanned: the product source under `apps/console`, `ee/src` and `packages/*/src` — not tests, e2e, fixtures,");
	L.push("scripts, migrations, seed data or type declarations.");
	L.push("");
	L.push("## Summary");
	L.push("");
	// No scanned-file count on the page: it moved with every new console module, so unrelated PRs
	// had to regenerate this page and conflicted with each other in the queue. `--json` still carries
	// counts.files, and the floor check below the scan still refuses a scan that read too little.
	L.push(`${census.machines.length} machines · ${census.counts.columns} machine-typed columns · ${census.counts.sites} write sites.`);
	L.push("");
	L.push("| Machine | Enum | Columns | Sites | Unguarded | Dynamic | Declared table |");
	L.push("|---|---|---|---|---|---|---|");
	for (const m of census.machines) {
		const direct = m.sites.filter((s) => !s.kind.startsWith("call:") && !s.kind.startsWith("rpc:") && !s.kind.includes("insert"));
		const unguarded = direct.filter((s) => s.from === null).length;
		const dynamic = m.sites.filter((s) => s.dynamic !== null).length;
		L.push(`| ${cell(m.name)} | \`${m.enum}\` | ${m.columns.length} | ${m.sites.length} | ${unguarded} | ${dynamic} | ${m.declared ? `\`${cell(m.declared)}\`` : "implicit"} |`);
	}
	L.push("");
	const und = undeclared(census);
	L.push("## Undeclared writes to declared machines");
	L.push("");
	if (und.length === 0) L.push("None.");
	else for (const u of und) L.push(`- ${cell(u)}`);
	L.push("");
	L.push("## Status enums outside the inventory");
	L.push("");
	L.push("Named `*status*`/`*state*` in the scanned schema, but no `STATE_MACHINES` row (declarations.mjs) because");
	L.push("they are not in the console schema the inventory's method reads:");
	L.push("");
	if (census.outside.length === 0) L.push("None.");
	else for (const o of census.outside) L.push(`- \`${cell(o)}\``);
	L.push("");
	for (const m of census.machines) {
		L.push(`## ${m.name}`);
		L.push("");
		L.push(`Enum \`${m.enum}\`${m.states.length ? `: ${m.states.map((s) => `\`${s}\``).join(" ")}` : ""}. Terminal: ${m.terminal.length ? m.terminal.map((s) => `\`${s}\``).join(" ") : "none declared"}.`);
		L.push(`Columns: ${m.columns.length ? m.columns.map((c) => `\`${c}\``).join(", ") : "none (not a database column)"}.`);
		L.push(m.declared ? `Declared table: \`${m.declared}\`.` : "Declared table: none — implicit (the sites below are its table).");
		L.push("");
		if (m.table) {
			L.push("| Event | From | To |");
			L.push("|---|---|---|");
			for (const [ev, t] of Object.entries(m.table)) L.push(`| \`${ev}\` | ${t.from.map((f) => `\`${f}\``).join(" ")} | \`${t.to}\` |`);
			L.push("");
		}
		if (m.sites.length === 0) {
			L.push(m.key.startsWith("ts:") ? "No database write sites: an in-memory machine whose writes are the declared functions." : "No write sites found.");
			L.push("");
			continue;
		}
		const showVerdict = m.table !== null;
		L.push(`| Site | Column | Kind | To | From | Guard${showVerdict ? " | Verdict" : ""} |`);
		L.push(`|---|---|---|---|---|---${showVerdict ? "|---" : ""}|`);
		for (const s of m.sites) {
			const to = s.event !== null ? `event \`${s.event}\`` : [s.to.map((t) => `\`${t}\``).join(" "), s.dynamic ? `dynamic: \`${cell(s.dynamic)}\`` : ""].filter(Boolean).join(" · ") || "—";
			const from = s.kind.startsWith("rpc:") || s.kind.includes("insert") || (s.kind.startsWith("call:") && s.from === null) ? "—" : s.from === null ? "unguarded" : s.from.length ? s.from.map((f) => `\`${f}\``).join(" ") : "(status tested, no literal)";
			const guard = [s.guard ? `\`${cell(s.guard)}\`` : "", s.checkedBy.length ? `checked by ${s.checkedBy.join(", ")}` : ""].filter(Boolean).join(" · ") || "—";
			L.push(`| \`${cell(s.id)}\` | \`${s.column}\` | ${s.kind} | ${to} | ${from} | ${guard}${showVerdict ? ` | ${cell(s.verdict)}` : ""} |`);
		}
		L.push("");
	}
	return `${L.join("\n").trimEnd()}\n`;
}

// ── check ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The verdict of `--check` over `tree`, as data.
 * @param {import("./lib/tree.mjs").Tree} tree
 * @param {Parameters<typeof buildCensus>[1]} [opts]
 * @returns {{ok: boolean, problems: string[]}}
 */
export function check(tree, opts) {
	const census = buildCensus(tree, opts);
	const problems = [];
	for (const u of undeclared(census)) problems.push(`UNDECLARED write to a declared machine: ${u}`);
	const want = render(census);
	const have = tree.exists(CENSUS_PATH) ? tree.read(CENSUS_PATH) : null;
	if (have === null) problems.push(`${CENSUS_PATH} is missing. Run: ${REGENERATE}`);
	else if (have !== want) {
		const a = have.split("\n");
		const b = want.split("\n");
		const diff = [];
		for (let i = 0; i < Math.max(a.length, b.length) && diff.length < 12; i++) {
			if (a[i] !== b[i]) diff.push(`  line ${i + 1}:\n    committed: ${a[i] ?? "(none)"}\n    generated: ${b[i] ?? "(none)"}`);
		}
		problems.push(`${CENSUS_PATH} is stale. Run: ${REGENERATE}\n${diff.join("\n")}`);
	}
	return { ok: problems.length === 0, problems };
}

// ── self-test ───────────────────────────────────────────────────────────────────────────────────

/**
 * A fixture tree: a schema with one declared machine and one implicit one, and a handful of writes.
 * @param {Record<string, string>} extra extra files (path → content)
 * @returns {string} the root
 */
export function fixtureTree(extra = {}) {
	const root = mkdtempSync(path.join(tmpdir(), "state-census-"));
	const files = {
		"apps/console/lib/db/schema/enums.ts": `export const projectStatus = pgEnum("project_status", ["DRAFT", "QUEUED", "ACTIVE", "RELEASED"]);\nexport const provisionJobStatus = pgEnum("provision_job_status", ["QUEUED", "CLAIMED", "SUCCESS", "FAILED"]);\n`,
		"apps/console/lib/db/schema/tables.ts": `export const projectEnvironments = pgTable("project_environments", {\n\tid: uuid(),\n\tstatus: projectStatus().default("DRAFT").notNull(),\n});\nexport const jobs = pgTable("jobs", {\n\tid: uuid(),\n\tstatus: provisionJobStatus().default("QUEUED").notNull(),\n});\n`,
		"apps/console/lib/db/env-status.ts": `export const ENV_TRANSITIONS = {\n\tenqueueDeploy: { from: ["DRAFT", "ACTIVE"], to: "QUEUED" },\n\tdeploySuccess: { from: ["QUEUED"], to: "ACTIVE" },\n\trelease: { from: ["ACTIVE"], to: "RELEASED" },\n} satisfies Record<string, EnvTransition>;\nexport async function transitionEnv(db, envId, context, jobId) { return true; }\n`,
		"apps/console/lib/db/programmables.sql": `CREATE OR REPLACE FUNCTION public.set_env_status(p_env_id UUID, p_from TEXT[], p_to TEXT) RETURNS BOOLEAN AS $$\nBEGIN\n  UPDATE public.project_environments SET status = p_to::public.project_status WHERE id = p_env_id AND status = ANY (p_from::public.project_status[]);\n  RETURN FOUND;\nEND;\n$$;\nCREATE OR REPLACE FUNCTION public.fail_job(p UUID) RETURNS void AS $$\nBEGIN\n  -- UPDATE jobs SET status = 'SUCCESS' is a comment and must not count\n  UPDATE public.jobs j SET status = 'FAILED'::public.provision_job_status, updated_at = now() WHERE j.id = p AND j.status IN ('QUEUED', 'CLAIMED');\nEND;\n$$;\n`,
		"apps/console/lib/jobs/run.ts": `export async function deploy(db, envId, jobId) {\n\tawait db.insert(jobs).values({ id: jobId });\n\tawait transitionEnv(db, envId, "enqueueDeploy", jobId);\n\tawait db.execute(sql\`select public.fail_job(\${jobId})\`);\n}\nexport async function claim(db, id) {\n\treturn db.update(jobs).set({ status: "CLAIMED" }).where(and(eq(jobs.id, id), eq(jobs.status, "QUEUED")));\n}\nexport async function force(db, id) {\n\tconst patch = { updated_at: new Date() };\n\tpatch.status = "SUCCESS";\n\treturn db.update(jobs).set(patch).where(eq(jobs.id, id));\n}\n`,
		"apps/console/tests/ignored.test.ts": `db.update(jobs).set({ status: "SUCCESS" });\n`,
		...extra,
	};
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		writeFileSync(path.join(root, rel), text);
	}
	return root;
}

/** The floors a fixture can meet. */
export const FIXTURE_FLOORS = { machines: 0, columns: 1, sites: 1, files: 1 };

/** The declared machine the fixture declares (the environment, as in DECLARED). */
export const FIXTURE_DECLARED = [{ ...DECLARED[0] }];

/**
 * The planted defects. Each must turn `check` red (or refuse), for the reason named.
 * @returns {number} failures
 */
function selfTest() {
	let failed = 0;
	const expect = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = "") => {
		console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     ${detail}`}`);
		if (!ok) failed++;
	};
	const opts = { floors: FIXTURE_FLOORS, declared: FIXTURE_DECLARED, escapes: {} };
	const roots = [];
	try {
		// 1. a clean fixture: every site found, the comment and the test file not counted
		const clean = fixtureTree();
		roots.push(clean);
		const census = buildCensus(makeTree(clean), opts);
		const job = census.machines.find((m) => m.key === "provision_job_status");
		const env = census.machines.find((m) => m.key === "project_status");
		const jobKinds = (job?.sites ?? []).map((s) => `${s.kind}:${s.to.join(",")}:${s.from === null ? "unguarded" : s.from.join(",")}`).sort();
		expect("finds the drizzle CAS update with its from-set", jobKinds.includes("update:CLAIMED:QUEUED"), jobKinds.join(" "));
		expect("finds a .set(ident) built in the file, as unguarded", jobKinds.includes("update:SUCCESS:unguarded"), jobKinds.join(" "));
		expect("finds the SQL update with its CASE-free literal and from-set", jobKinds.includes("sql-update:FAILED:CLAIMED,QUEUED"), jobKinds.join(" "));
		expect("an insert without the column writes its default", jobKinds.includes("insert:QUEUED:unguarded"), jobKinds.join(" "));
		expect("an RPC call of a writing SQL function is a site", (job?.sites ?? []).some((s) => s.kind === "rpc:fail_job"), jobKinds.join(" "));
		expect("a commented UPDATE and a test file are not sites", !jobKinds.some((k) => k.startsWith("sql-update:SUCCESS")) && (job?.sites ?? []).filter((s) => s.to.includes("SUCCESS")).length === 1, jobKinds.join(" "));
		expect("the env writer call is read as its event", (env?.sites ?? []).some((s) => s.event === "enqueueDeploy" && s.verdict === "event enqueueDeploy"), JSON.stringify(env?.sites));
		expect("the CAS function's own UPDATE is CAS", (env?.sites ?? []).some((s) => s.verdict === "CAS"), JSON.stringify(env?.sites));
		expect("no undeclared write in the clean fixture", undeclared(census).length === 0, undeclared(census).join("\n"));
	} catch (err) {
		expect("the clean fixture builds", false, String(err));
	}
	try {
		const root = fixtureTree();
		roots.push(root);
		mkdirSync(path.join(root, "docs/exercise"), { recursive: true });
		const tree = makeTree(root);
		writeFileSync(path.join(root, CENSUS_PATH), render(buildCensus(tree, opts)));
		expect("a freshly written page checks clean", check(makeTree(root), opts).ok, check(makeTree(root), opts).problems.join("\n"));
		writeFileSync(path.join(root, CENSUS_PATH), "# stale\n");
		const stale = check(makeTree(root), opts);
		expect("a stale page fails", !stale.ok && stale.problems.some((p) => p.includes("stale")), stale.problems.join("\n"));
	} catch (err) {
		expect("the round trip runs", false, String(err));
	}
	// 2. PLANTED: a direct write to a declared machine's column, outside its table
	try {
		const root = fixtureTree({
			"apps/console/lib/envs/hack.ts": `export async function resurrect(db, id) {\n\tawait db.update(projectEnvironments).set({ status: "ACTIVE" }).where(eq(projectEnvironments.id, id));\n}\n`,
		});
		roots.push(root);
		const census = buildCensus(makeTree(root), opts);
		const u = undeclared(census);
		expect("PLANTED a bare env status write is UNDECLARED", u.some((x) => x.includes("hack.ts › resurrect")), u.join("\n") || "(none)");
	} catch (err) {
		expect("PLANTED a bare env status write is UNDECLARED", false, String(err));
	}
	// 3. PLANTED: a writer call naming an event the table does not have
	try {
		const root = fixtureTree({
			"apps/console/lib/envs/typo.ts": `export async function go(db, id) {\n\tawait transitionEnv(db, id, "deploySucess", null);\n}\n`,
		});
		roots.push(root);
		const u = undeclared(buildCensus(makeTree(root), opts));
		expect("PLANTED a writer call with an unknown event is UNDECLARED", u.some((x) => x.includes("typo.ts › go")), u.join("\n") || "(none)");
	} catch (err) {
		expect("PLANTED a writer call with an unknown event is UNDECLARED", false, String(err));
	}
	// 3b. A machine declared in the table module: writes that name its events through the table, a
	//     write that names a target without the same event's from-set, an insert read through signedJob,
	//     and a guard built by a same-file helper.
	try {
		const jobTable = { ...DECLARED[0], enum: "provision_job_status", columns: ["jobs.status"], table: { file: "apps/console/lib/jobs/table.ts", marker: "JOB_EVENTS" }, initial: ["QUEUED"], writers: [], casFunctions: ["fail_job"], tableModule: "apps/console/lib/jobs/table.ts" };
		const root = fixtureTree({
			"apps/console/lib/jobs/table.ts": `export const JOB_EVENTS = {\n\tclaim: { from: ["QUEUED"], to: "CLAIMED" },\n\tsettle: { from: ["CLAIMED"], to: "FAILED" },\n} as const;\n`,
			"apps/console/lib/db/signed-job.ts": `export function signedJob(values) {\n\treturn { ...values, config_snapshot_sig: "x" };\n}\n`,
			"apps/console/lib/jobs/flows.ts": [
				`export async function viaTable(db, id) {\n\treturn db.update(jobs).set({ status: JOB_EVENTS.claim.to }).where(and(eq(jobs.id, id), inArray(jobs.status, [...JOB_EVENTS.claim.from])));\n}`,
				`export async function targetOnly(db, id) {\n\treturn db.update(jobs).set({ status: JOB_EVENTS.claim.to }).where(eq(jobs.id, id));\n}`,
				`export async function signedSuccess(db) {\n\treturn db.insert(jobs).values(signedJob({ id: "j", status: "SUCCESS" }));\n}`,
				`export async function signedDefault(db) {\n\treturn db.insert(jobs).values(signedJob({ id: "j" }));\n}`,
				`function stillClaimed(id) {\n\treturn and(eq(jobs.id, id), eq(jobs.status, "CLAIMED"));\n}`,
				`export async function viaHelper(db, id) {\n\treturn db.update(jobs).set({ status: "FAILED" }).where(stillClaimed(id));\n}`,
			].join("\n"),
		});
		roots.push(root);
		const census = buildCensus(makeTree(root), { ...opts, declared: [...FIXTURE_DECLARED, jobTable] });
		const sites = census.machines.find((m) => m.key === "provision_job_status")?.sites ?? [];
		const verdict = (/** @type {string} */ fn) => sites.find((x) => x.fn === fn)?.verdict ?? "(no site)";
		expect("a write naming its event through the table is that event", verdict("viaTable") === "event claim", verdict("viaTable"));
		expect("PLANTED a table target without its event's from-set is UNDECLARED", verdict("targetOnly").startsWith("UNDECLARED"), verdict("targetOnly"));
		expect("PLANTED a non-initial insert inside signedJob is UNDECLARED", verdict("signedSuccess").startsWith("UNDECLARED"), verdict("signedSuccess"));
		expect("an insert inside signedJob without the column writes its default", verdict("signedDefault") === "initial", verdict("signedDefault"));
		expect("a guard built by a same-file helper is read for its from-set", verdict("viaHelper") === "event settle", verdict("viaHelper"));
	} catch (err) {
		expect("the declared-table fixture builds", false, String(err));
	}
	// 3c. PLANTED: a pass-through builder that writes a status is refused, not read through
	try {
		const root = fixtureTree({
			"apps/console/lib/db/signed-job.ts": `export function signedJob(values) {\n\treturn { ...values, status: "SUCCESS" };\n}\n`,
			"apps/console/lib/jobs/flows.ts": `export async function f(db) {\n\treturn db.insert(jobs).values(signedJob({ id: "j" }));\n}\n`,
		});
		roots.push(root);
		let refused = false;
		try {
			buildCensus(makeTree(root), opts);
		} catch (err) {
			refused = err instanceof Refusal && /no longer a pass-through/.test(err.message);
		}
		expect("PLANTED a pass-through builder that writes a status is REFUSED", refused);
	} catch (err) {
		expect("PLANTED a pass-through builder that writes a status is REFUSED", false, String(err));
	}
	// 3d. The enclosing function is the one that holds the write: an arrow callback passed to a
	//     method call (`const ids = rows.map((r) => …)`) is not a named function, neither for a
	//     write after that statement nor for a write inside the callback; a function wrapped in a
	//     bare call (`const handler = withAuth(async () => …)`) is, but only up to the call's close.
	try {
		const root = fixtureTree({
			"apps/console/lib/jobs/purge.ts": [
				`export async function afterMap(db, rows, id) {\n\tconst ids = rows.map((r) => r.id);\n\tawait db.update(jobs).set({ status: "CLAIMED" }).where(and(inArray(jobs.id, ids), eq(jobs.status, "QUEUED")));\n}`,
				`export async function afterMultiLineMap(db, rows) {\n\tconst picked = rows.filter((r) => {\n\t\treturn r.ok;\n\t});\n\tawait db.update(jobs).set({ status: "FAILED" }).where(eq(jobs.id, picked[0]));\n}`,
				`export async function insideMap(db, rows) {\n\tconst all = rows.map((r) => db.update(jobs).set({ status: "SUCCESS" }).where(eq(jobs.id, r)));\n\tawait Promise.all(all);\n}`,
				`export const wrapped = withAuth(async (db, id) => {\n\treturn db.update(jobs).set({ status: "CLAIMED" }).where(and(eq(jobs.id, id), eq(jobs.status, "QUEUED")));\n});`,
				`const afterWrapper = 1;\nexport async function laterFn(db, id) {\n\treturn db.update(jobs).set({ status: "FAILED" }).where(and(eq(jobs.id, id), eq(jobs.status, "CLAIMED")));\n}`,
			].join("\n"),
		});
		roots.push(root);
		const census = buildCensus(makeTree(root), opts);
		const fns = (census.machines.find((m) => m.key === "provision_job_status")?.sites ?? []).filter((s) => s.file.endsWith("purge.ts")).map((s) => s.fn).sort();
		const want = ["afterMap", "afterMultiLineMap", "insideMap", "laterFn", "wrapped"];
		expect("a write after `const x = rows.map((…` is credited to the function holding it", fns.includes("afterMap") && fns.includes("afterMultiLineMap") && !fns.includes("ids") && !fns.includes("picked"), fns.join(" "));
		expect("a write inside a method-call callback is credited to the surrounding function", fns.includes("insideMap") && !fns.includes("all"), fns.join(" "));
		expect("a function wrapped in a bare call is named by its const, and ends at the call", fns.includes("wrapped") && fns.includes("laterFn"), fns.join(" "));
		expect("every write in the file is credited exactly once to its function", JSON.stringify(fns) === JSON.stringify(want), fns.join(" "));
	} catch (err) {
		expect("the enclosing-function fixture builds", false, String(err));
	}
	// 4. PLANTED: an empty scan is a refusal
	try {
		const root = mkdtempSync(path.join(tmpdir(), "state-census-empty-"));
		roots.push(root);
		let refused = false;
		try {
			buildCensus(makeTree(root));
		} catch (err) {
			refused = err instanceof Refusal;
		}
		expect("PLANTED an empty tree is REFUSED, not a page of zeros", refused);
	} catch (err) {
		expect("PLANTED an empty tree is REFUSED", false, String(err));
	}
	for (const r of roots) rmSync(r, { recursive: true, force: true });
	console.log(failed === 0 ? "\nself-test: all passed" : `\nself-test: ${failed} FAILED`);
	return failed;
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────

/** Entry point. */
function main() {
	const mode = process.argv[2];
	const known = ["--write", "--check", "--json", "--self-test"];
	if (!known.includes(mode ?? "")) {
		console.error(`usage: node scripts/exercise/state-census.mjs ${known.join("|")}`);
		process.exit(2);
	}
	try {
		if (mode === "--self-test") process.exit(selfTest() === 0 ? 0 : 1);
		const tree = makeTree(ROOT);
		if (mode === "--json") {
			process.stdout.write(`${JSON.stringify(buildCensus(tree), null, 2)}\n`);
			return;
		}
		if (mode === "--write") {
			const census = buildCensus(tree);
			writeFileSync(path.join(ROOT, CENSUS_PATH), render(census));
			const u = undeclared(census);
			console.log(`wrote ${CENSUS_PATH}: ${census.machines.length} machines, ${census.counts.sites} write sites`);
			if (u.length > 0) {
				console.error(`\n${u.length} UNDECLARED write(s) to declared machines — --check will fail:\n${u.join("\n")}`);
				process.exit(1);
			}
			return;
		}
		const verdict = check(tree);
		if (verdict.ok) {
			console.log(`${CENSUS_PATH}: current`);
			return;
		}
		for (const p of verdict.problems) console.error(p);
		process.exit(1);
	} catch (err) {
		if (err instanceof Refusal) {
			console.error(`REFUSED: ${err.message}`);
			process.exit(1);
		}
		throw err;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

/** Reads a file relative to the repository root; exported for the console test. */
export function readRepoFile(rel) {
	return readFileSync(path.join(ROOT, rel), "utf8");
}
