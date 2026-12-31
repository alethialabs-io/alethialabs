#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE EVENT CATALOGUE CENSUS (#10665, STD-07 E1 and E3). Run by `pnpm check:beta`
// (scripts/beta-checks/run.mjs); `--self-test` and `--json` run it on its own.
//
// `apps/console/lib/events/catalogue.json` lists every event the Activity log (`authz_activity_log`)
// can hold: its sentence, the actor kinds that may cause it, the surfaces (`via`) it arrives through,
// whether it names an environment, and whether repeats of it fold into one row. A catalogue is a claim
// about the tree, so this census checks it in BOTH directions:
//
//   1. TREE → CATALOGUE. Every event the code can write is catalogued:
//      · every pair in the PDP's permission matrix (lib/authz/registry.ts MATRIX). The PDP records
//        every denial and every allowed non-read (lib/authz/activity.ts enforceDecision), so each pair
//        is a row the log can hold; a read pair only when denied.
//      · every explicit recording site: `recordActivity(`, `recordAllowed(`, `recordSystemActivity(`
//        and `recordActivityEvent(` under the scan roots, with the event named from its literal arguments.
//      · every direct writer: a `.insert(authzActivityLog)` or a raw `insert into authz_activity_log`
//        outside the one writer (lib/events/record.ts and lib/authz/activity.ts). Each is a ledger row
//        in the debt file (STD-07 E2: one writer).
//   2. CATALOGUE → TREE. Every catalogued event is emitted somewhere: by a site found in (1), or by
//      the PDP for a matrix pair. A catalogued event nobody emits yet is DEBT and must be named in the
//      debt file with the issue that lifts it.
//
// The debt file (`apps/console/lib/events/catalogue-debt.json`) can only fall: every row is checked
// in both directions. A site that is no longer unreadable, a writer that is gone, an event that is now
// emitted: each makes its row STALE, and a stale row fails. `count` is exact, so more fails (new
// drift) and fewer fails (lower the count). A new row is the thing for review to stop.
//
// ── An event's id ───────────────────────────────────────────────────────────────────────────────
// A row written with the `event` column carries its id. A row without one (every row written before
// #10665, and every PDP row) is named `<resource_type>.<action>`, or by the action alone when the
// action is already dotted (`verify_exception.created`). lib/events/catalogue.ts `eventIdOf` is the
// same rule for the reader.
//
// ── Omissions, stated rather than inferred ─────────────────────────────────────────────────────
//   · A site whose action or resource type is not a string literal, nor a `const` bound to one in
//     the same file, is UNREADABLE: the census cannot name its event. Each file's unreadable sites are
//     a debt row with an exact count; the catalogue must still list what they write, by hand.
//   · A call to a recording seam through a variable (`const rec = recordActivity; rec(…)`) is not
//     matched; a member call (`core.recordActivity(…)`, how ee/ reaches the seam) is. A method
//     SIGNATURE of that name in an interface reads as an unreadable site, so ee/'s injected-dependency
//     types are written as property types (`recordActivity: (…) => void`), which are not matched.
//   · Tests, fixtures and `lib/seed/**` (the demo seed) are not scanned for sites; the demo seed is a
//     direct writer with a recorded reason.
//
// Usage:  node scripts/beta-checks/event-catalogue.mjs [--self-test | --json]

import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const title = "Every Activity event is in the catalogue, and every catalogued event is emitted (debt can only fall)";

/** The six actor kinds (DECISIONS A-32). Mirrors lib/events/kinds.ts ACTOR_KINDS. */
export const ACTOR_KINDS = ["person", "agent", "token", "git", "system", "staff"];
/** The surfaces an event arrives through. Mirrors lib/events/kinds.ts EVENT_VIA. */
export const EVENT_VIA = ["console", "cli", "mcp", "assistant", "api", "git", "schedule", "runner"];
/** Whether an event names an environment. */
export const ENVIRONMENT = ["required", "optional", "none"];

const CATALOGUE = "apps/console/lib/events/catalogue.json";
const DEBT = "apps/console/lib/events/catalogue-debt.json";
const REGISTRY = "apps/console/lib/authz/registry.ts";
const SCAN_ROOTS = ["apps/console/app", "apps/console/lib", "ee/src"];
/** The one writer. A direct insert here is the seam itself, not a second writer. */
const WRITER_FILES = new Set(["apps/console/lib/authz/activity.ts", "apps/console/lib/events/record.ts"]);
const SEAMS = ["recordActivity", "recordAllowed", "recordSystemActivity", "recordActivityEvent"];
/** Below this many sites the scan has stopped matching, not the tree become clean. */
const SITE_FLOOR = 60;
const EVENT_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/**
 * Every `.ts`/`.tsx` file under `dir`, skipping tests, fixtures, node_modules and the demo seed.
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "__tests__" || name === "fixtures") continue;
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			out.push(...walk(full));
			continue;
		}
		if (!/\.tsx?$/.test(name) || /\.(test|spec)\.tsx?$/.test(name) || name.endsWith(".d.ts")) continue;
		out.push(full);
	}
	return out;
}

/**
 * The text of a call's argument list, from the `(` at `open` to its matching `)`. Strings, template
 * literals and comments are skipped so a paren inside them does not count.
 * @param {string} src
 * @param {number} open index of the opening paren
 * @returns {string | null}
 */
export function callArgs(src, open) {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const c = src[i];
		if (c === '"' || c === "'" || c === "`") {
			const q = c;
			for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
			continue;
		}
		if (c === "/" && src[i + 1] === "/") {
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		if (c === "/" && src[i + 1] === "*") {
			i = src.indexOf("*/", i + 2);
			if (i < 0) return null;
			i++;
			continue;
		}
		if (c === "(" || c === "{" || c === "[") depth++;
		else if (c === ")" || c === "}" || c === "]") {
			depth--;
			if (depth === 0) return src.slice(open + 1, i);
		}
	}
	return null;
}

/**
 * Splits an argument list at its top-level commas.
 * @param {string} args
 * @returns {string[]}
 */
export function splitArgs(args) {
	const out = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < args.length; i++) {
		const c = args[i];
		if (c === '"' || c === "'" || c === "`") {
			const q = c;
			for (i++; i < args.length && args[i] !== q; i++) if (args[i] === "\\") i++;
			continue;
		}
		if (c === "(" || c === "{" || c === "[") depth++;
		else if (c === ")" || c === "}" || c === "]") depth--;
		else if (c === "," && depth === 0) {
			out.push(args.slice(start, i).trim());
			start = i + 1;
		}
	}
	const last = args.slice(start).trim();
	if (last) out.push(last);
	return out;
}

/**
 * The string a source expression stands for: a plain literal, or a `const NAME = "…"` declared in
 * the same file. Anything else is null (unreadable).
 * @param {string | undefined} expr
 * @param {string} src the whole file
 * @returns {string | null}
 */
export function literalOf(expr, src) {
	if (!expr) return null;
	const e = expr.trim();
	const lit = /^(["'])([^"'`\\]*)\1$/.exec(e) ?? /^`([^`$\\]*)`$/.exec(e);
	if (lit) return lit[2] ?? lit[1];
	if (/^[A-Za-z_$][\w$]*$/.test(e)) {
		const decl = new RegExp(`\\bconst\\s+${e}\\s*(?::[^=]+)?=\\s*(["'])([^"'\\\\]*)\\1`).exec(src);
		if (decl) return decl[2];
	}
	return null;
}

/**
 * The value of `key:` inside an object-literal argument, as {@link literalOf} reads it. `undefined`
 * when the object does not name the key at all; null when it names it with something unreadable.
 * @param {string | undefined} obj
 * @param {string} key
 * @param {string} src
 * @returns {string | null | undefined}
 */
export function propOf(obj, key, src) {
	if (!obj || !obj.trim().startsWith("{")) return undefined;
	const inner = obj.trim().slice(1, -1);
	for (const part of splitArgs(inner)) {
		const m = new RegExp(`^${key}\\s*:\\s*([\\s\\S]+)$`).exec(part);
		if (m) return literalOf(m[1], src);
		if (part === key) return literalOf(key, src);
	}
	return undefined;
}

/**
 * An event id from an action and a resource type: the action alone when it is already dotted,
 * else `<type>.<action>`. The same rule as lib/events/catalogue.ts `eventIdOf`.
 * @param {string} action
 * @param {string} type
 * @returns {string}
 */
export function eventIdFrom(action, type) {
	return action.includes(".") ? action : `${type}.${action}`;
}

/**
 * Reads one recording call's event, or null when it cannot be named from the source.
 * @param {string} seam
 * @param {string[]} args
 * @param {string} src
 * @returns {string | null}
 */
export function eventOfCall(seam, args, src) {
	if (seam === "recordActivityEvent") {
		const ev = propOf(args[0], "event", src);
		return ev ?? null;
	}
	// recordActivity(actor, action, resource, opts) · recordAllowed(actor, action, resource, opts)
	// · recordSystemActivity(orgId, action, resource, opts). The action is the second argument; for
	// recordAllowed an `opts.recordAs` replaces it (lib/authz/activity.ts recordAllowed).
	let action = literalOf(args[1], src);
	if (seam === "recordAllowed") {
		const as = propOf(args[3], "recordAs", src);
		if (as === null) return null;
		if (as !== undefined) action = as;
	}
	if (action === null) return null;
	if (action.includes(".")) return action;
	const type = propOf(args[2], "type", src);
	if (type === null || type === undefined) return null;
	return eventIdFrom(action, type);
}

/**
 * Every recording site and direct writer under the scan roots.
 * @param {string} root
 * @returns {{ sites: Array<{file: string, line: number, seam: string, event: string | null}>, writers: Map<string, number> }}
 */
export function scanTree(root) {
	const sites = [];
	const writers = new Map();
	for (const scanRoot of SCAN_ROOTS) {
		for (const full of walk(join(root, scanRoot))) {
			const file = relative(root, full);
			const src = readFileSync(full, "utf8");
			if (!WRITER_FILES.has(file)) {
				const direct =
					(src.match(/\.insert\(\s*authzActivityLog\s*\)/g)?.length ?? 0) +
					(src.match(/insert\s+into\s+(public\.)?authz_activity_log\b/gi)?.length ?? 0);
				if (direct > 0) writers.set(file, direct);
			}
			// The demo seed is a writer but not scanned for sites; the seam itself is not a site of itself.
			if (file.startsWith("apps/console/lib/seed/") || WRITER_FILES.has(file)) continue;
			for (const seam of SEAMS) {
				const re = new RegExp(`(?<![\\w$])${seam}\\s*\\(`, "g");
				for (let m = re.exec(src); m; m = re.exec(src)) {
					const before = src.slice(Math.max(0, m.index - 40), m.index);
					// A declaration or an import is not a call.
					if (/function\s+$|import\s*\{[^}]*$|\bas\s+$/.test(before)) continue;
					const open = m.index + m[0].length - 1;
					const args = callArgs(src, open);
					if (args === null) continue;
					const line = src.slice(0, m.index).split("\n").length;
					sites.push({ file, line, seam, event: eventOfCall(seam, splitArgs(args), src) });
				}
			}
		}
	}
	return { sites, writers };
}

/**
 * The PDP's permission matrix as `[resource, action]` pairs, parsed from registry.ts `MATRIX`.
 * @param {string} root
 * @returns {Array<[string, string]>}
 */
export function registryPairs(root) {
	const src = readFileSync(join(root, REGISTRY), "utf8");
	const block = /const MATRIX[^=]*=\s*\{([\s\S]*?)\n\};/.exec(src);
	if (!block) return [];
	const pairs = [];
	for (const m of block[1].matchAll(/^\s*([a-z_]+)\s*:\s*\[([^\]]*)\]/gm)) {
		for (const a of m[2].matchAll(/"([a-z_]+)"/g)) pairs.push([m[1], a[1]]);
	}
	return pairs;
}

/**
 * Checks the catalogue's own shape. Returns one finding per malformed entry.
 * @param {Record<string, unknown>} events
 * @returns {string[]}
 */
export function validateCatalogue(events) {
	const findings = [];
	for (const [id, raw] of Object.entries(events)) {
		const where = `catalogue ${id}`;
		if (!EVENT_ID.test(id)) findings.push(`${where}: an event id is dotted lower snake case (a.b)`);
		if (typeof raw !== "object" || raw === null) {
			findings.push(`${where}: not an object`);
			continue;
		}
		const e = /** @type {Record<string, unknown>} */ (raw);
		if (typeof e.sentence !== "string" || e.sentence.trim() === "") findings.push(`${where}: no sentence`);
		if (typeof e.example !== "string" || e.example.trim() === "") findings.push(`${where}: no example`);
		for (const [key, allowed] of [["actor_kinds", ACTOR_KINDS], ["via", EVENT_VIA]]) {
			const v = e[key];
			if (!Array.isArray(v) || v.length === 0) findings.push(`${where}: ${key} is a non-empty list`);
			else for (const x of v) if (!allowed.includes(x)) findings.push(`${where}: ${key} has unknown "${x}"`);
		}
		if (!ENVIRONMENT.includes(/** @type {string} */ (e.environment))) {
			findings.push(`${where}: environment is one of ${ENVIRONMENT.join(", ")}`);
		}
		if (typeof e.fold !== "boolean") findings.push(`${where}: fold is true or false`);
		if (e.denied_only !== undefined && typeof e.denied_only !== "boolean") findings.push(`${where}: denied_only is true or false`);
		if (e.replaced_by !== undefined && !(typeof e.replaced_by === "string" && e.replaced_by in events)) {
			findings.push(`${where}: replaced_by names an event that is not catalogued`);
		}
		if (e.fold === true && e.denied_only === true) findings.push(`${where}: a refusal is never folded (R-36 Q4)`);
	}
	return findings;
}

/**
 * The census. Returns its findings and the derived view.
 * @param {{ catalogue: Record<string, any>, debt: any, sites: Array<{file: string, line: number, seam: string, event: string | null}>, writers: Map<string, number>, pairs: Array<[string, string]>, readOnly: string[] }} input
 * @returns {{ findings: string[], emitted: Set<string> }}
 */
export function census({ catalogue, debt, sites, writers, pairs, readOnly }) {
	const findings = [...validateCatalogue(catalogue)];
	const emitted = new Set();

	if (sites.length < SITE_FLOOR) {
		findings.push(`found ${sites.length} recording sites, below the floor of ${SITE_FLOOR}: the scan stopped matching; find out why, do not lower the floor`);
	}
	if (pairs.length === 0) findings.push(`read no pairs from ${REGISTRY} MATRIX: the parser stopped matching`);

	// 1a. PDP pairs.
	for (const [resource, action] of pairs) {
		const id = eventIdFrom(action, resource);
		emitted.add(id);
		const entry = catalogue[id];
		if (!entry) {
			findings.push(`PDP pair ${resource}:${action} records ${id}, which is not catalogued`);
			continue;
		}
		const readPair = readOnly.includes(action);
		if (readPair && entry.denied_only !== true) findings.push(`catalogue ${id}: a read is recorded only when denied; set denied_only: true`);
		if (!readPair && entry.denied_only === true) findings.push(`catalogue ${id}: denied_only, but the PDP records this action when allowed too`);
	}

	// 1b. Explicit sites.
	const unreadable = new Map();
	for (const s of sites) {
		if (s.event === null) {
			unreadable.set(s.file, (unreadable.get(s.file) ?? 0) + 1);
			continue;
		}
		emitted.add(s.event);
		if (!catalogue[s.event]) findings.push(`${s.file}:${s.line} ${s.seam} records ${s.event}, which is not catalogued`);
	}

	// Debt, checked both ways.
	const debtUnreadable = new Map((debt.unreadable ?? []).map((r) => [r.file, r]));
	for (const [file, count] of unreadable) {
		const row = debtUnreadable.get(file);
		if (!row) findings.push(`${file}: ${count} recording site(s) whose event cannot be read from the source; name it with a literal or add an "unreadable" debt row`);
		else if (row.count !== count) findings.push(`${file}: the debt row says ${row.count} unreadable site(s), the tree has ${count}; set count to ${count}`);
	}
	for (const [file] of debtUnreadable) if (!unreadable.has(file)) findings.push(`debt unreadable ${file}: stale (no unreadable site left); delete the row`);

	// 1c. Direct writers.
	const debtWriters = new Map((debt.writers ?? []).map((r) => [r.file, r]));
	for (const [file, count] of writers) {
		const row = debtWriters.get(file);
		if (!row) findings.push(`${file}: writes authz_activity_log directly (${count}x); write through recordActivityEvent (lib/events/record.ts), or add a "writers" row with its reason`);
		else if (row.count !== count) findings.push(`${file}: the writers row says ${row.count} direct insert(s), the tree has ${count}; set count to ${count}`);
	}
	for (const [file] of debtWriters) if (!writers.has(file)) findings.push(`debt writers ${file}: stale (no direct insert left); delete the row`);
	for (const row of [...(debt.unreadable ?? []), ...(debt.writers ?? [])]) {
		if (typeof row.reason !== "string" && typeof row.lifts !== "string") findings.push(`debt ${row.file}: a row carries a reason (a decision) or lifts (the issue that removes it)`);
	}

	// 2. Catalogue → tree, plus the events the direct writers and unreadable sites write (named in
	// their debt rows' `events`, since the census cannot read them).
	for (const row of [...(debt.unreadable ?? []), ...(debt.writers ?? [])]) {
		for (const id of row.events ?? []) {
			emitted.add(id);
			if (!catalogue[id]) findings.push(`debt ${row.file}: names ${id}, which is not catalogued`);
		}
	}
	const debtPending = new Map((debt.not_emitted ?? []).map((r) => [r.event, r]));
	for (const id of Object.keys(catalogue)) {
		if (emitted.has(id)) continue;
		const row = debtPending.get(id);
		if (!row) findings.push(`catalogue ${id}: nothing emits it; emit it, remove it, or add a "not_emitted" debt row naming the issue that lifts it`);
		else if (typeof row.lifts !== "string" || !/#\d+/.test(row.lifts)) findings.push(`debt not_emitted ${id}: lifts names an issue (#n)`);
	}
	for (const [id] of debtPending) {
		if (!catalogue[id]) findings.push(`debt not_emitted ${id}: not in the catalogue; delete the row`);
		else if (emitted.has(id)) findings.push(`debt not_emitted ${id}: stale (it is emitted now); delete the row`);
	}
	return { findings, emitted };
}

/**
 * The read-only actions the PDP does not record when allowed, parsed from lib/authz/activity.ts.
 * @param {string} root
 * @returns {string[]}
 */
export function readOnlyActions(root) {
	const src = readFileSync(join(root, "apps/console/lib/authz/activity.ts"), "utf8");
	const m = /READ_ONLY[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(src);
	return m ? [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]) : [];
}

/**
 * Runs the census over a repository root.
 * @param {string} root
 * @returns {{ findings: string[], emitted: Set<string>, sites: number }}
 */
export function runCensus(root) {
	const catalogueFile = join(root, CATALOGUE);
	const debtFile = join(root, DEBT);
	if (!existsSync(catalogueFile)) return { findings: [`${CATALOGUE} is missing`], emitted: new Set(), sites: 0 };
	const catalogue = JSON.parse(readFileSync(catalogueFile, "utf8")).events ?? {};
	const debt = existsSync(debtFile) ? JSON.parse(readFileSync(debtFile, "utf8")) : {};
	const { sites, writers } = scanTree(root);
	const readOnly = readOnlyActions(root);
	const out = census({ catalogue, debt, sites, writers, pairs: registryPairs(root), readOnly });
	if (readOnly.length === 0) out.findings.push("read no READ_ONLY actions from lib/authz/activity.ts: the parser stopped matching");
	return { ...out, sites: sites.length };
}

/** @param {{ root: string }} ctx @returns {string[]} */
export default function check({ root }) {
	return runCensus(root).findings;
}

/**
 * Proves the census can fail in each direction: an uncatalogued site, an unemitted event, a stale
 * debt row, an unrecorded direct writer and a malformed entry must each be reported.
 * @returns {number}
 */
export function selfTest() {
	let problems = 0;
	/** @param {boolean} ok @param {string} what */
	const expect = (ok, what) => {
		if (!ok) {
			problems++;
			console.error(`✗ self-test: ${what}`);
		}
	};
	const entry = { sentence: "s", example: "e", actor_kinds: ["person"], via: ["console"], environment: "none", fold: false };
	const sites = Array.from({ length: SITE_FLOOR }, (_, i) => ({ file: "f.ts", line: i, seam: "recordActivity", event: "org.edit" }));
	const base = { catalogue: { "org.edit": entry }, debt: {}, sites, writers: new Map(), pairs: [["org", "edit"]], readOnly: ["view"] };
	expect(census(base).findings.length === 0, "a clean tree must pass");
	expect(census({ ...base, sites: [...sites, { file: "g.ts", line: 1, seam: "recordActivity", event: "org.nope" }] }).findings.some((f) => f.includes("org.nope")), "an uncatalogued site must fail");
	expect(census({ ...base, catalogue: { ...base.catalogue, "a.b": entry } }).findings.some((f) => f.includes("a.b")), "an unemitted event must fail");
	expect(census({ ...base, catalogue: { ...base.catalogue, "a.b": entry }, debt: { not_emitted: [{ event: "a.b", lifts: "#1" }] } }).findings.length === 0, "an unemitted event with debt must pass");
	expect(census({ ...base, debt: { not_emitted: [{ event: "org.edit", lifts: "#1" }] } }).findings.some((f) => f.includes("stale")), "stale not_emitted debt must fail");
	expect(census({ ...base, writers: new Map([["w.ts", 1]]) }).findings.some((f) => f.includes("w.ts")), "an unrecorded direct writer must fail");
	expect(census({ ...base, writers: new Map([["w.ts", 2]]), debt: { writers: [{ file: "w.ts", count: 1, reason: "r" }] } }).findings.some((f) => f.includes("set count")), "a writer count that grew must fail");
	expect(census({ ...base, sites: [...sites, { file: "u.ts", line: 1, seam: "recordActivity", event: null }] }).findings.some((f) => f.includes("u.ts")), "an unreadable site without debt must fail");
	expect(census({ ...base, debt: { unreadable: [{ file: "u.ts", count: 1, lifts: "#1" }] } }).findings.some((f) => f.includes("stale")), "stale unreadable debt must fail");
	expect(census({ ...base, catalogue: { "org.edit": { ...entry, via: ["fax"] } } }).findings.some((f) => f.includes("fax")), "an unknown via must fail");
	expect(census({ ...base, sites: [] }).findings.some((f) => f.includes("floor")), "an empty scan must fail");
	expect(census({ ...base, pairs: [["org", "view"]], catalogue: { ...base.catalogue, "org.view": entry } }).findings.some((f) => f.includes("denied_only")), "a read pair must be denied_only");

	// The source readers, on planted text.
	const dir = mkdtempSync(join(tmpdir(), "event-catalogue-self-test-"));
	try {
		mkdirSync(join(dir, "apps/console/lib/x"), { recursive: true });
		writeFileSync(
			join(dir, "apps/console/lib/x/a.ts"),
			[
				'const KIND = "runner";',
				'recordActivity(actor, "edit", { type: "org", id: x });',
				'recordActivity(actor, "verify_exception.created", { type: "job" }, { reason: "a, b" });',
				'recordAllowed(actor, "manage_tokens", { type: "org" }, { recordAs: "create_service_token" });',
				"recordSystemActivity(orgId, \"found\", { type: KIND, id }, { reason: r });",
				"recordActivity(actor, ACTIONS[which], { type: \"org\" });",
				'core.recordActivity({ userId, orgId }, "join", { type: "member" });',
				'recordActivityEvent({ event: "drift.checked", actor });',
				"await tx.insert(authzActivityLog).values({});",
			].join("\n"),
		);
		const { sites, writers } = scanTree(dir);
		const events = sites.map((s) => s.event);
		expect(events.includes("org.edit"), "a literal site must be read");
		expect(events.includes("verify_exception.created"), "a dotted action must be its own id");
		expect(events.includes("org.create_service_token"), "recordAs must replace the action");
		expect(events.includes("runner.found"), "a const-bound type must be read");
		expect(events.includes("drift.checked"), "recordActivityEvent's event must be read");
		expect(events.includes("member.join"), "a member call (core.recordActivity) must be read");
		expect(events.filter((e) => e === null).length === 1, "an indexed action must be unreadable");
		expect(writers.get("apps/console/lib/x/a.ts") === 1, "a direct insert must be found");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (problems === 0) console.log("event-catalogue self-test: the census fails in both directions and on stale debt.");
	return problems === 0 ? 0 : 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	const out = runCensus(root);
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify({ sites: out.sites, emitted: [...out.emitted].sort(), findings: out.findings }, null, 2));
	} else {
		for (const f of out.findings) console.error(`  ${f}`);
		console.log(`event-catalogue: ${out.sites} sites, ${out.emitted.size} emitted events, ${out.findings.length} finding(s).`);
	}
	process.exit(out.findings.length === 0 ? 0 : 1);
}
