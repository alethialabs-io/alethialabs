#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The console's feedback system, held to its six mechanical rules (#10094; the spec is
// management/design/feedback-system-2026-12-26/SPEC.md §7, approved 2026-12-26).
//
// WHY THIS EXISTS. The spec rests on one sentence: tell the person once, in the place they are looking,
// for as long as it stays true. The audit behind it counted 136 direct toast calls in 49 files, about 85
// success toasts that repeat what the screen already shows, five toast durations, zero Undo buttons, and
// "Something went wrong" 44 times in the English catalogue. No guard read any of it. This one reads the
// six things a tokenizer can see:
//
//   F1  an `import`/`export … from "sonner"` (or a dynamic `import("sonner")`) anywhere except
//       packages/ui/src/notify.tsx and packages/ui/src/sonner.tsx. `notify` is the one way to raise a
//       toast; a re-export under another name is refused too, because that is how F1 would be defeated.
//   F2  a `useActionMutation(` call whose options object has no top-level `outcome` key, or has a
//       `successMessage` key. Every caller must DECLARE which row of the decision table it is on.
//   F3  a `notify.<m>(` or `toast(` / `toast.<m>(` call whose first argument is a string or template
//       LITERAL. Copy comes from the catalogue (`t(…)`) or a sentence function, so it can be translated.
//   F4  `duration:` inside a `notify.<m>(` / `toast…(` argument list, and `toast.loading(` /
//       `toast.promise(` anywhere. Durations live in notify.tsx; nothing narrates progress in a toast.
//   F5  in the ENGLISH catalogue (apps/console/i18n/messages/en/*.json, apps/console/i18n/sentences/en.json):
//       a string containing "Something went wrong", "Please", "Failed to", "We couldn't", "cannot be
//       undone", "Recorded in Activity", or a curly apostrophe; and an em dash in a string whose key
//       path has a segment ending in Toast, Failed, Error or Errors. One finding per string.
//   F6  a `<Button` whose `disabled={…}` reads `isPending` and that has no `pending` prop: a button that
//       goes grey with no motion and no verb (the extension of check:no-adhoc-spinner the spec names).
//       Not a finding: a button labelled by one dismiss word (Cancel, Back, Discard, Dismiss, Keep
//       editing, Not now — as a literal, a `t("…cancel")` key or a member path), read from its
//       `aria-label`, `title` or children. It holds still while the action beside it runs.
//
// WHAT IS DELIBERATELY NOT MATCHED, so nobody reads this as more than it is (SPEC §7 "Stated limits"):
//   · whether a result is visible on screen. F2 forces `outcome: { on: "screen" }` or `on: "elsewhere"`
//     to be WRITTEN; whether the declaration is true is a review question;
//   · the wording beyond the listed phrases. F5 bans known-bad phrases, it does not judge copy;
//   · `toast` or `notify` bound to another name, and a sonner import reached through a variable
//     (`await import(name)`);
//   · F2 counts a call whose options are not an object literal (`useActionMutation(fn, opts)`) as
//     non-conforming, because the key cannot be read; that is the conservative answer, not a parse;
//   · F6 reads only `isPending` (TanStack's flag, and the name every caller uses for it). A disabled
//     button driven by a differently-named boolean is not seen;
//   · F6's dismiss exemption reads the LABEL, not what the button does: a Cancel that in fact submits
//     would be exempt, and a dismiss button labelled by a sentence or an icon alone is still a finding;
//   · tests, e2e, stories, `.d.ts`, and anything outside the scanned directories.
// The comment stripper is the tokenizer from check-toast-raw-error.mjs (itself check-single-keydown's):
// an apostrophe in JSX text can be misread as a quote, which can hide the rest of THAT line.
//
// THE LEDGER is scripts/feedback-allowlist.yaml, one row per (rule, file), with two kinds of row as in
// apps/console/shared-surface-allowlist.yaml:
//   · `reason:` a DECISION that this file's matches are correct (none exist at the start);
//   · `lifts:`  measured DEBT, naming the board issue that removes it. A row may also name the page
//     `lane:` that owns the file (jobs, approvals, evidence, alerts, connectors), so a lane redesigning
//     that page knows the debt is its to pay.
// Every row's `count` is checked EXACTLY, in both directions: more matches fail (new drift), fewer fail
// too (lower the count, delete the row at zero), and a row for a file with none is stale. That per-row
// exactness IS the ratchet: a new row and a count going up are each a visible line in the diff.
//
// Each rule's total is DERIVED from the rows and printed, never stored. A stored total was merge skew by
// construction: two PRs that each lowered a different row both had to edit the same total line, each was
// green alone, and git merged the row edits cleanly while the stacked total was wrong (three queue
// batches failed on it, 2026-12-26). A `totals:` block in the ledger is refused, so it cannot come back.
// When every row is gone the ledger is `entries: []` and the guard has no ledger left to spend.
//
// Usage:  node scripts/check-feedback.mjs [--self-test]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { callArguments, stripComments } from "./check-toast-raw-error.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "scripts/feedback-allowlist.yaml";

/** The rules, in order, with the one-line fix each prints. */
export const RULES = {
	F1: 'raise toasts through `notify` (@repo/ui/notify), the only module that imports "sonner"',
	F2: "declare `outcome` on useActionMutation (SPEC §5.3): { on: \"screen\" } when the screen shows the result; never `successMessage`",
	F3: "pass a catalogue sentence (`t(…)`) or a sentence function, never a literal",
	F4: "durations live in notify.tsx (done 5 s, undo 8 s, problem until dismissed); progress belongs on the control, never in a toast",
	F5: "rewrite the sentence (SPEC §4): \"Couldn't {verb} {object}.\", \"This can't be undone.\", straight apostrophes, no \"Please\"",
	F6: "give the button `pending={…}` so it shows motion and its own verb, not just grey",
};

/** Page lanes a debt row may name: their directories are being redesigned by another lane. */
export const LANES = ["jobs", "approvals", "evidence", "alerts", "connectors"];

/** Source directories read by F1–F4 and F6. */
export const SOURCE_DIRS = [
	"apps/console/app/",
	"apps/console/components/",
	"apps/console/hooks/",
	"apps/console/lib/",
	"packages/ui/src/",
];

/** The English catalogue files read by F5. */
export const CATALOGUE_DIRS = ["apps/console/i18n/messages/en/", "apps/console/i18n/sentences/en.json"];

/** The modules that ARE the toast system: exempt from F1, F3 and F4. */
export const TOAST_HOME = new Set(["packages/ui/src/notify.tsx", "packages/ui/src/sonner.tsx"]);

const EXTS = /\.(ts|tsx|js|jsx|mjs)$/;

/** Is this tracked source path one the code rules read? */
export function inSourceScope(path) {
	if (!EXTS.test(path)) return false;
	if (!SOURCE_DIRS.some((d) => path.startsWith(d))) return false;
	if (/(^|\/)(tests|e2e|__tests__|node_modules|stories)\//.test(path)) return false;
	if (/\.(test|spec|stories)\.[a-z]+$/.test(path)) return false;
	if (/\.d\.ts$/.test(path)) return false;
	return true;
}

/** Is this tracked path an English catalogue file F5 reads? */
export function inCatalogueScope(path) {
	if (path === "apps/console/i18n/sentences/en.json") return true;
	return path.startsWith("apps/console/i18n/messages/en/") && path.endsWith(".json");
}

/** The 1-based line of an offset. */
function lineAt(text, offset) {
	let n = 1;
	for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) n++;
	return n;
}

/** The first non-space character at or after `i`, with its index. */
function nextNonSpace(text, i) {
	let j = i;
	while (j < text.length && /\s/.test(text[j])) j++;
	return { ch: text[j], at: j };
}

// ── F1 ─────────────────────────────────────────────────────────────────────────────────────────────

/** `import … from "sonner"`, `export … from "sonner"`, `import "sonner"`, `import("sonner")`. */
const SONNER_STATIC = /(?<![\w$.])(?:import|export)\b[^;]*?\bfrom\s*["']sonner["']|(?<![\w$.])import\s*["']sonner["']/g;
const SONNER_DYNAMIC = /(?<![\w$.])import\s*\(\s*["']sonner["']\s*\)/g;

/** F1 findings in already-stripped code. */
export function findSonnerImports(code) {
	const out = [];
	for (const re of [SONNER_STATIC, SONNER_DYNAMIC]) {
		for (const m of code.matchAll(re)) out.push(m.index);
	}
	return out.sort((a, b) => a - b);
}

// ── F2 ─────────────────────────────────────────────────────────────────────────────────────────────

const MUTATION_NAME = /(?<![\w$.])useActionMutation\b/g;

/** Index just past a balanced `<…>` starting at `i` (which must be `<`), or -1. `=>` is not a close. */
function skipTypeArguments(code, i) {
	let depth = 0;
	for (let j = i; j < code.length; j++) {
		const ch = code[j];
		if (ch === "<") depth++;
		else if (ch === ">" && code[j - 1] !== "=") {
			depth--;
			if (depth === 0) return j + 1;
		} else if (ch === ";" || ch === "{") return -1;
	}
	return -1;
}

/** Splits an argument list (strings already blanked) on its top-level commas. */
export function splitTopLevel(args) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < args.length; i++) {
		const ch = args[i];
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") depth--;
		else if (ch === "," && depth === 0) {
			parts.push(args.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(args.slice(start));
	return parts;
}

/** The text of an object literal at nesting depth 1 only (deeper content blanked), or null. */
export function topLevelKeysText(objectText) {
	const trimmed = objectText.trim();
	if (!trimmed.startsWith("{")) return null;
	let depth = 0;
	let out = "";
	for (const ch of trimmed) {
		if (ch === "(" || ch === "[" || ch === "{") {
			depth++;
			out += depth === 1 ? ch : " ";
			continue;
		}
		if (ch === ")" || ch === "]" || ch === "}") {
			out += depth === 1 ? ch : " ";
			depth--;
			continue;
		}
		out += depth === 1 ? ch : ch === "\n" ? "\n" : " ";
	}
	return out;
}

/** Does a depth-1 object text declare `key` (as `key:`, shorthand `key,`/`key }`, or a method)? */
export function hasKey(keysText, key) {
	return new RegExp(`(?:^|[{,\\s])${key}\\s*(?:[:,}(]|\\?\\s*:)`).test(keysText);
}

/** F2: offsets of `useActionMutation(` calls whose options lack `outcome` or carry `successMessage`. */
export function findUndeclaredOutcomes(code) {
	const out = [];
	for (const m of code.matchAll(MUTATION_NAME)) {
		// The definition, and type positions, are not calls.
		const before = code.slice(Math.max(0, m.index - 20), m.index);
		if (/\bfunction\s+$/.test(before) || /\btypeof\s+$/.test(before)) continue;
		let { ch, at } = nextNonSpace(code, m.index + m[0].length);
		if (ch === "<") {
			const past = skipTypeArguments(code, at);
			if (past < 0) continue;
			({ ch, at } = nextNonSpace(code, past));
		}
		if (ch !== "(") continue;
		const args = callArguments(code, at);
		if (args === null) continue;
		const parts = splitTopLevel(args);
		const options = parts[1];
		const keys = options === undefined ? null : topLevelKeysText(options);
		const declared = keys !== null && hasKey(keys, "outcome") && !hasKey(keys, "successMessage");
		if (!declared) out.push(m.index);
	}
	return out;
}

// ── F3 / F4 ────────────────────────────────────────────────────────────────────────────────────────

/** A toast-raising call: `toast(`, `toast.<m>(`, `notify.<m>(`; not a property of something else. */
const TOAST_LIKE = /(?<![\w$.])(toast|notify)\s*(?:\.\s*([A-Za-z_$][\w$]*)\s*)?\(/g;

/** F3 and F4 findings in already-stripped code: `{ f3: offsets, f4: offsets }`. */
export function findToastCalls(code) {
	const f3 = [];
	const f4 = [];
	for (const m of code.matchAll(TOAST_LIKE)) {
		const [, receiver, method] = m;
		// `notify(` with no method is not the API; `toast.dismiss(id)` carries no copy.
		if (receiver === "notify" && !method) continue;
		if (method === "dismiss" || method === "custom") continue;
		const open = m.index + m[0].length - 1;
		if (receiver === "toast" && (method === "loading" || method === "promise")) f4.push(m.index);
		const { ch } = nextNonSpace(code, open + 1);
		if (ch === '"' || ch === "'" || ch === "`") f3.push(m.index);
		const args = callArguments(code, open);
		if (args !== null && /(?<![\w$])duration\s*:/.test(args)) f4.push(m.index);
	}
	return { f3, f4 };
}

// ── F6 ─────────────────────────────────────────────────────────────────────────────────────────────

const BUTTON_OPEN = /<Button(?=[\s/>])/g;

/**
 * The attribute text of the JSX opening tag starting at `start` (`<Button`), up to its closing `>` or
 * `/>`: brace expressions kept (strings inside them blanked), attribute strings blanked. Null when it
 * never closes.
 */
export function openingTagAttributes(code, start) {
	let depth = 0;
	let quote = null;
	let out = "";
	for (let i = start; i < code.length; i++) {
		const ch = code[i];
		if (quote) {
			if (ch === "\\") {
				out += "  ";
				i++;
				continue;
			}
			if (ch === quote) quote = null;
			out += ch === "\n" ? "\n" : " ";
			continue;
		}
		if (ch === '"' || ch === "'" || (ch === "`" && depth > 0)) {
			quote = ch;
			out += " ";
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") depth--;
		else if (ch === ">" && depth === 0) return out;
		out += ch;
	}
	return null;
}

/** The depth-0 view of a tag's attribute text: brace expressions blanked. */
function depthZero(attrs) {
	let depth = 0;
	let out = "";
	for (const ch of attrs) {
		if (ch === "{") depth++;
		if (depth === 0) out += ch;
		else out += " ";
		if (ch === "}") depth--;
	}
	return out;
}

/** The expression of `name={…}` in a tag's attribute text, or null. */
function attributeExpression(attrs, name) {
	const m = new RegExp(`(?<![\\w-])${name}\\s*=\\s*\\{`).exec(attrs);
	if (!m) return null;
	let depth = 0;
	for (let i = m.index + m[0].length - 1; i < attrs.length; i++) {
		if (attrs[i] === "{") depth++;
		else if (attrs[i] === "}") {
			depth--;
			if (depth === 0) return attrs.slice(m.index + m[0].length, i);
		}
	}
	return null;
}

/**
 * A label that dismisses rather than acts: the last segment of a catalogue key or member path, or a
 * literal word, that IS or STARTS one of these words at a camelCase boundary — `cancel`,
 * `create.cancel`, `detail.cancelRename`, `LICENSE.cancel`, `back`, `discard`, `Cancel`. `backup`
 * and `closeAccount` do not match: `backup` has no boundary, and `close` is not in the list on
 * purpose, because "Close account" acts.
 */
const DISMISS_LABEL = /^(?:cancel|back|discard|dismiss|keepEditing|notNow)(?:[A-Z]\w*)?$/;

/**
 * The label a `<Button>` is named by, reduced to one word: its `aria-label`/`title` expression or
 * its children, when either is a single `t("…")` call, a member path or a literal word. Null for
 * anything else (an icon plus text, a ternary, a sentence), which is then not exempted.
 */
function buttonLabelWord(code, start, attrs) {
	const raw = code.slice(start, start + attrs.length);
	/** The word a single label expression reduces to, or null. */
	const word = (text) => {
		const e = text.trim();
		const key = /^[\w$.]*\(\s*["'`]([\w.]+)["'`]\s*(?:,[^)]*)?\)$/.exec(e);
		if (key) return key[1].split(".").pop();
		const member = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/.exec(e);
		if (member) return e.split(".").pop();
		const literal = /^[A-Za-z]+$/.exec(e);
		if (literal) return e.charAt(0).toLowerCase() + e.slice(1);
		return null;
	};
	for (const name of ["aria-label", "title"]) {
		const expr = attributeExpression(raw, name);
		if (expr !== null) return word(expr);
		const quoted = new RegExp(`(?<![\\w-])${name}\\s*=\\s*"([^"]*)"`).exec(raw);
		if (quoted) return word(quoted[1]);
	}
	if (/\/\s*$/.test(attrs)) return null;
	const end = code.indexOf("</Button>", start + attrs.length + 1);
	if (end === -1) return null;
	const children = code.slice(start + attrs.length + 1, end).trim();
	const braced = /^\{([^{}]*)\}$/.exec(children);
	return word(braced ? braced[1] : children);
}

/**
 * F6: offsets of `<Button` tags disabled by `isPending` with no `pending` prop. A button whose label
 * dismisses ({@link DISMISS_LABEL}) is not the action that is running: it goes still while the
 * action runs, and motion on it would say the wrong thing, so it is not a finding.
 */
export function findSilentPendingButtons(code) {
	const out = [];
	for (const m of code.matchAll(BUTTON_OPEN)) {
		const attrs = openingTagAttributes(code, m.index);
		if (attrs === null) continue;
		const disabled = attributeExpression(attrs, "disabled");
		if (disabled === null || !/(?<![\w$])isPending(?![\w$])/.test(disabled)) continue;
		if (/(?<![\w-])pending(?=[\s=/>]|$)/.test(depthZero(attrs))) continue;
		const label = buttonLabelWord(code, m.index, attrs);
		if (label !== null && DISMISS_LABEL.test(label)) continue;
		out.push(m.index);
	}
	return out;
}

// ── F5 ─────────────────────────────────────────────────────────────────────────────────────────────

/** The phrases F5 refuses anywhere in an English string. */
export const BANNED_PHRASES = [
	/something went wrong/i,
	/(?<![\w])please(?![\w])/i,
	/(?<![\w])failed to(?![\w])/i,
	/(?<![\w])we couldn['’]t(?![\w])/i,
	/cannot be undone/i,
	/recorded in activity/i,
	/’/,
];

/** A key path segment that names an error, failure or toast sentence. */
const ERRORISH_SEGMENT = /(toast|failed|error|errors)$/i;

/** Every string leaf of a parsed catalogue as `[keyPath, value]`. */
function leaves(node, path, out) {
	if (typeof node === "string") out.push([path, node]);
	else if (Array.isArray(node)) node.forEach((v, i) => leaves(v, [...path, String(i)], out));
	else if (node && typeof node === "object") {
		for (const [k, v] of Object.entries(node)) leaves(v, [...path, k], out);
	}
	return out;
}

/** F5 findings for one catalogue's text: `{ key, value }` per offending string. */
export function findCatalogueCopy(text) {
	const out = [];
	for (const [path, value] of leaves(JSON.parse(text), [], [])) {
		const banned = BANNED_PHRASES.some((re) => re.test(value));
		const dash = value.includes("—") && path.some((seg) => ERRORISH_SEGMENT.test(seg));
		if (banned || dash) out.push({ key: path.join("."), value });
	}
	return out;
}

// ── Per file ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Every finding in one tracked file, ignoring the ledger: `{ rule, line, text }[]`. Out-of-scope
 * files have none.
 */
export function scanFile(path, src) {
	if (inCatalogueScope(path)) {
		return findCatalogueCopy(src).map((f) => ({ rule: "F5", line: 0, text: `${f.key}: ${f.value}` }));
	}
	if (!inSourceScope(path)) return [];
	const code = stripComments(src);
	const raw = src.split("\n");
	const at = (rule, offset) => {
		const line = lineAt(code, offset);
		return { rule, line, text: (raw[line - 1] ?? "").trim() };
	};
	const out = [];
	const home = TOAST_HOME.has(path);
	if (!home) for (const o of findSonnerImports(code)) out.push(at("F1", o));
	for (const o of findUndeclaredOutcomes(code)) out.push(at("F2", o));
	if (!home) {
		const { f3, f4 } = findToastCalls(code);
		for (const o of f3) out.push(at("F3", o));
		for (const o of f4) out.push(at("F4", o));
	}
	if (/\.(tsx|jsx)$/.test(path)) for (const o of findSilentPendingButtons(code)) out.push(at("F6", o));
	return out;
}

// ── Ledger ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Applies the ledger. A (rule, file) with findings and no row: each finding is a violation. A row whose
 * count differs: a mismatch. A row with no findings: stale.
 */
export function evaluate(files, ledger) {
	const violations = [];
	const mismatches = [];
	const used = new Set();
	for (const [path, src] of files) {
		const found = scanFile(path, src);
		const byRule = new Map();
		for (const f of found) byRule.set(f.rule, [...(byRule.get(f.rule) ?? []), f]);
		for (const [rule, list] of byRule) {
			const index = ledger.entries.findIndex((e) => e.rule === rule && e.file === path);
			if (index < 0) {
				for (const f of list) violations.push({ path, ...f });
				continue;
			}
			used.add(index);
			const entry = ledger.entries[index];
			if (entry.count !== list.length) mismatches.push({ path, rule, want: entry.count, got: list.length, found: list });
		}
	}
	const stale = ledger.entries.filter((_, i) => !used.has(i));
	return { violations, mismatches, stale };
}

/** Each rule's total, derived from the rows. */
export function deriveTotals(entries) {
	const totals = Object.fromEntries(Object.keys(RULES).map((r) => [r, 0]));
	for (const e of entries) totals[e.rule] += e.count;
	return totals;
}

/**
 * Parses the ledger — exactly the shape the file documents. Throws on any unrecognised line, a row
 * missing `rule`/`file`/`count`, a row with neither or both of `reason` and `lifts`, a `lifts` that
 * names no issue, an unknown rule or lane, a duplicate (rule, file), and a stored `totals:` block
 * (totals are derived — see the header).
 */
export function parseLedger(text) {
	const entries = [];
	let section = null;
	let inline = false;
	let current = null;
	const finish = () => {
		if (!current) return;
		for (const k of ["rule", "file", "count"]) {
			if (current[k] === undefined) throw new Error(`ledger row is missing "${k}": ${JSON.stringify(current)}`);
		}
		if (!(current.rule in RULES)) throw new Error(`ledger row names an unknown rule ${current.rule}: ${current.file}`);
		if ((current.reason === undefined) === (current.lifts === undefined)) {
			throw new Error(`ledger row needs exactly one of "reason" and "lifts": ${current.rule} ${current.file}`);
		}
		if (current.lifts !== undefined && !/^#[1-9][0-9]*$/.test(current.lifts)) {
			throw new Error(`ledger row's "lifts" must name one issue as "#<n>": ${current.rule} ${current.file}`);
		}
		if (current.lane !== undefined && !LANES.includes(current.lane)) {
			throw new Error(`ledger row's "lane" must be one of ${LANES.join(", ")}: ${current.rule} ${current.file}`);
		}
		if (!/^[1-9][0-9]*$/.test(current.count)) throw new Error(`ledger row's "count" is not a positive integer: ${current.rule} ${current.file}`);
		current.count = Number(current.count);
		if (entries.some((e) => e.rule === current.rule && e.file === current.file)) {
			throw new Error(`ledger lists ${current.rule} ${current.file} twice`);
		}
		entries.push(current);
		current = null;
	};
	text.split("\n").forEach((rawLine, n) => {
		const line = rawLine.replace(/\s+$/, "");
		if (line === "" || /^\s*#/.test(line)) return;
		const where = `${LEDGER}:${n + 1}`;
		if (line === "totals:") {
			throw new Error(`${where}: a stored "totals:" block — totals are derived from the rows and printed; delete the block`);
		}
		const top = /^entries:\s*(\[\])?$/.exec(line);
		if (top) {
			if (section !== null) throw new Error(`${where}: "entries:" given twice`);
			section = "entries";
			inline = top[1] !== undefined;
			return;
		}
		if (section !== "entries") throw new Error(`${where}: expected "entries:" — got ${JSON.stringify(line)}`);
		if (inline) throw new Error(`${where}: "entries: []" is empty, but a line follows it`);
		const field = /^ {2}(- | {2})(rule|file|count|reason|lifts|lane):\s+(.+)$/.exec(line);
		if (!field) throw new Error(`${where}: not a row field — ${JSON.stringify(line)}`);
		if (field[1] === "- ") {
			finish();
			current = {};
		} else if (!current) throw new Error(`${where}: a field before any "- " row`);
		if (current[field[2]] !== undefined) throw new Error(`${where}: "${field[2]}" given twice`);
		current[field[2]] = field[3].replace(/^(["'])(.*)\1$/, "$2");
	});
	finish();
	if (section !== "entries") throw new Error(`${LEDGER}: needs "entries:"`);
	return { entries };
}

/** The tracked files this guard reads, with their contents. */
function trackedSources(root) {
	const listed = execFileSync("git", ["ls-files", "-z", ...SOURCE_DIRS, ...CATALOGUE_DIRS], {
		cwd: root,
		maxBuffer: 64 * 1024 * 1024,
	})
		.toString()
		.split("\0")
		.filter((p) => p && (inSourceScope(p) || inCatalogueScope(p)));
	return listed.map((p) => [p, readFileSync(join(root, p), "utf8")]);
}

/** Prints the result and returns the exit code. */
function report({ violations, mismatches, stale }, scanned, totals) {
	for (const v of violations) console.error(`✗ ${v.rule} ${v.path}${v.line ? `:${v.line}` : ""}  ${v.text}\n    ${RULES[v.rule]}`);
	for (const m of mismatches) {
		const where = m.found.map((f) => (f.line ? f.line : f.text.split(":")[0])).join(", ");
		const what =
			m.got > m.want
				? `has ${m.got} ${m.rule} finding(s), its ledger row allows ${m.want} — ${RULES[m.rule]}`
				: `has ${m.got} ${m.rule} finding(s), its ledger row still says ${m.want} — lower the count in ${LEDGER}`;
		console.error(`✗ ${m.path} (${where}) ${what}`);
	}
	for (const s of stale) console.error(`✗ stale ledger row: ${s.rule} ${s.file} has no finding any more — delete it from ${LEDGER}`);
	if (violations.length || mismatches.length || stale.length) {
		console.error(
			`\ncheck-feedback: ${violations.length} new finding(s), ${mismatches.length} count mismatch(es), ${stale.length} stale row(s).`,
		);
		return 1;
	}
	const summary = Object.entries(totals).map(([r, n]) => `${r} ${n}`).join(" · ");
	console.log(`✓ check-feedback: ${scanned} files, no unrecorded finding (ledger: ${summary})`);
	return 0;
}

// ── Self-test ──────────────────────────────────────────────────────────────────────────────────────

/** Every case is [description, path, source, expected rules]. The exit code is the test. */
function selfTest() {
	const C = "apps/console/components/x.tsx";
	const L = "apps/console/lib/x.ts";
	const N = "packages/ui/src/notify.tsx";
	const E = "apps/console/i18n/messages/en/x.json";
	const cases = [
		// F1
		["a named sonner import", C, 'import { toast } from "sonner";', ["F1"]],
		["a type-only sonner import", C, 'import type { ExternalToast } from "sonner";', ["F1"]],
		["a multi-line sonner import", C, 'import {\n  toast,\n  Toaster,\n} from "sonner";', ["F1"]],
		["a re-export of sonner", L, 'export { toast as say } from "sonner";', ["F1"]],
		["a dynamic sonner import", L, 'const s = await import("sonner");', ["F1"]],
		["a side-effect sonner import", C, 'import "sonner";', ["F1"]],
		["notify.tsx may import sonner", N, 'import { toast } from "sonner";', []],
		["another package is fine", C, 'import { x } from "sonner-extra";', []],
		["a commented import is not one", C, '// import { toast } from "sonner";', []],
		// F2
		["useActionMutation without outcome", C, "const m = useActionMutation(save, { invalidates: [k] });", ["F2"]],
		["useActionMutation with successMessage", C, 'const m = useActionMutation(save, { invalidates: [k], outcome: { on: "screen" }, successMessage: t("x") });', ["F2"]],
		["useActionMutation with outcome", C, 'const m = useActionMutation(save, { invalidates: [k], outcome: { on: "screen" } });', []],
		["generic type arguments", C, 'const m = useActionMutation<A, B>(save, {\n  invalidates: [k],\n  outcome: { on: "screen" },\n});', []],
		["generic with an arrow type", C, "const m = useActionMutation<(a: A) => B, C>(save, { invalidates: [k] });", ["F2"]],
		["outcome only nested, not top-level", C, "const m = useActionMutation(save, { invalidates: [k], onSuccess: () => ({ outcome: 1 }) });", ["F2"]],
		["shorthand outcome", C, "const m = useActionMutation(save, { invalidates: [k], outcome });", []],
		["options in a variable cannot be read", C, "const m = useActionMutation(save, opts);", ["F2"]],
		["no options at all", C, "const m = useActionMutation(save);", ["F2"]],
		["the definition is not a call", L, "export function useActionMutation<T, V>(action: A, options: O) {}", []],
		["a successMessage in a string is not a key", C, 'const m = useActionMutation(save, { invalidates: [k], outcome: { on: "screen" }, x: "successMessage:" });', []],
		// F3 / F4
		["a literal toast", C, 'toast.success("Saved");', ["F3"]],
		["a template-literal toast", C, "toast.error(`Deleted ${name}`);", ["F3"]],
		["a bare literal toast", C, "toast('Hi');", ["F3"]],
		["a literal notify", C, 'notify.done("Saved", { subject: "x" });', ["F3"]],
		["a catalogue toast", C, 'toast.success(t("saved"));', []],
		["a catalogue notify", C, 'notify.done(t("saved"), { subject: id });', []],
		["toast.dismiss carries no copy", C, 'toast.dismiss("job-1");', []],
		["a duration in a toast", C, "toast.error(t('x'), { duration: Infinity });", ["F4"]],
		["a duration in a notify", C, "notify.problem(t('x'), { subject: s, duration: 1 });", ["F4"]],
		["toast.loading", C, "toast.loading(t('x'));", ["F4"]],
		["toast.promise", C, "toast.promise(p, { loading: t('a') });", ["F4"]],
		["a literal toast.loading is both", C, 'toast.loading("Deploying…");', ["F3", "F4"]],
		["a duration outside a toast", C, "const o = { duration: 5 };", []],
		["another receiver's toast", C, 'ui.toast("x");', []],
		["notify.tsx may set durations", N, 'toast.custom(render, { duration: DONE_MS });', []],
		// F6
		["a silent pending button", C, "<Button disabled={m.isPending} onClick={go}>Save</Button>", ["F6"]],
		["a combined disabled", C, "<Button\n  disabled={!valid || save.isPending}\n>Save</Button>", ["F6"]],
		["a button with pending", C, "<Button disabled={m.isPending} pending={m.isPending}>Save</Button>", []],
		["a bare pending prop", C, "<Button pending disabled={isPending}>Save</Button>", []],
		["a self-closing silent button", C, "<Button disabled={isPending} />", ["F6"]],
		["disabled by something else", C, "<Button disabled={!valid}>Save</Button>", []],
		["an arrow in an attribute", C, "<Button onClick={() => a > b} disabled={isPending}>Go</Button>", ["F6"]],
		["a > in an attribute string", C, '<Button title="a > b" disabled={isPending}>Go</Button>', ["F6"]],
		["pending only inside an expression", C, "<Button onClick={() => pending(1)} disabled={isPending}>Go</Button>", ["F6"]],
		["ButtonGroup is not Button", C, "<ButtonGroup disabled={isPending}>x</ButtonGroup>", []],
		["a Cancel beside the running action", C, '<Button variant="ghost" disabled={m.isPending} onClick={close}>\n  {t("cancel")}\n</Button>', []],
		["a nested cancel key", C, '<Button disabled={m.isPending}>{t("create.cancel")}</Button>', []],
		["a member-path cancel", C, "<Button disabled={m.isPending}>{LICENSE.cancel}</Button>", []],
		["a literal Cancel", C, "<Button disabled={save.isPending}>\n  Cancel\n</Button>", []],
		["Back and Discard", C, '<Button disabled={m.isPending}>{t("back")}</Button><Button disabled={m.isPending}>{t("discard")}</Button>', []],
		["an icon button named cancel", C, '<Button aria-label={t("detail.cancelRename")} disabled={m.isPending}><X /></Button>', []],
		["a quoted aria-label", C, '<Button aria-label="Cancel" disabled={m.isPending}><X /></Button>', []],
		["backup is not back", C, '<Button disabled={m.isPending}>{t("backup")}</Button>', ["F6"]],
		["close is not exempt", C, '<Button disabled={m.isPending}>{t("closeAccount")}</Button>', ["F6"]],
		["a cancel inside a sentence is not a label", C, '<Button disabled={m.isPending}><X /> {t("cancel")}</Button>', ["F6"]],
		["a ternary label still needs pending", C, '<Button disabled={m.isPending}>{m.isPending ? t("saving") : t("cancel")}</Button>', ["F6"]],
		["a self-closing button has no label", C, "<Button disabled={m.isPending} />", ["F6"]],
		["a .ts file has no JSX", L, "const s = '<Button disabled={isPending}>';", []],
		// Scope
		["a test file is out of scope", "apps/console/components/x.test.tsx", 'toast.success("x");', []],
		["an e2e file is out of scope", "apps/console/e2e/x.spec.ts", 'toast.success("x");', []],
	];
	let failed = 0;
	for (const [name, path, src, want] of cases) {
		const got = scanFile(path, src).map((f) => f.rule).sort().join(",");
		if (got !== [...want].sort().join(",")) {
			failed++;
			console.error(`✗ self-test: ${name}: got [${got}], want [${want.join(",")}]`);
		}
	}
	// F5 on a catalogue.
	const catalogue = JSON.stringify({
		a: { saveFailed: "Couldn't save — try again.", ok: "Couldn't save. Try again." },
		b: "Something went wrong.",
		c: "Please sign in.",
		d: "Failed to load.",
		e: "We couldn't save.",
		f: "This cannot be undone.",
		g: "It’s gone.",
		h: "Token revoked. Recorded in Activity.",
		i: "A range — not an error key.",
		j: "This can't be undone.",
		k: { deleteError: "Not deleted — the row is locked." },
		l: "Applause!",
	});
	const f5 = scanFile(E, catalogue).map((f) => f.text.split(":")[0]).join(",");
	const f5want = "a.saveFailed,b,c,d,e,f,g,h,k.deleteError";
	if (f5 !== f5want) {
		failed++;
		console.error(`✗ self-test: F5 found [${f5}], want [${f5want}]`);
	}
	if (scanFile("apps/console/i18n/messages/bg/x.json", catalogue).length !== 0) {
		failed++;
		console.error("✗ self-test: F5 read the Bulgarian catalogue; it reads only English");
	}
	// Line numbers point at the call.
	const lined = scanFile(C, "a;\n\ntoast.success(\n  'x',\n);")[0];
	if (lined?.line !== 3) {
		failed++;
		console.error(`✗ self-test: reported line ${lined?.line}, want 3`);
	}
	// The ledger in both directions.
	const two = 'toast.success("a");\ntoast.success("b");';
	const ledger = { entries: [{ rule: "F3", file: C, count: 2, lifts: "#1" }] };
	const exact = evaluate(new Map([[C, two]]), ledger);
	if (exact.violations.length || exact.mismatches.length || exact.stale.length) {
		failed++;
		console.error("✗ self-test: an exact ledger did not pass");
	}
	if (evaluate(new Map([[C, `${two}\ntoast.info("c");`]]), ledger).mismatches[0]?.got !== 3) {
		failed++;
		console.error("✗ self-test: a third call did not exceed the ledger");
	}
	if (evaluate(new Map([[C, 'toast.success("a");']]), ledger).mismatches[0]?.got !== 1) {
		failed++;
		console.error("✗ self-test: a removed call did not fail the stale count");
	}
	if (evaluate(new Map([[C, "const a = 1;"]]), ledger).stale.length !== 1) {
		failed++;
		console.error("✗ self-test: a row for a clean file was not stale");
	}
	if (evaluate(new Map([[C, two]]), { entries: [] }).violations.length !== 2) {
		failed++;
		console.error("✗ self-test: an unrecorded file did not report each finding");
	}
	if (evaluate(new Map([[C, two]]), { entries: [{ ...ledger.entries[0], rule: "F1" }] }).violations.length !== 2) {
		failed++;
		console.error("✗ self-test: a row for another rule excused the finding");
	}
	// The parser.
	const good = `entries:\n  - rule: F3\n    file: ${C}\n    count: 2\n    lifts: "#1"\n    lane: jobs\n`;
	const parsed = parseLedger(good);
	if (parsed.entries.length !== 1 || parsed.entries[0].count !== 2 || parsed.entries[0].lane !== "jobs") {
		failed++;
		console.error("✗ self-test: parseLedger misread a well-formed ledger");
	}
	if (parseLedger("entries: []\n").entries.length !== 0) {
		failed++;
		console.error("✗ self-test: the empty ledger did not parse");
	}
	if (deriveTotals(parsed.entries).F3 !== 2 || deriveTotals(parsed.entries).F1 !== 0) {
		failed++;
		console.error("✗ self-test: the totals were not derived from the rows");
	}
	// Merge skew: two branches each lower a DIFFERENT row of one base ledger; git merges both edits
	// cleanly (they touch different lines). The merged ledger must parse and pass against the merged
	// tree with no follow-up edit — the failure a stored total caused in three queue batches.
	const D = "apps/console/components/__self_test__/d.tsx";
	const row = (file, n) => `  - rule: F3\n    file: ${file}\n    count: ${n}\n    lifts: "#1"\n`;
	const base = `entries:\n${row(C, 2)}${row(D, 2)}`;
	const branchA = base.replace(row(C, 2), row(C, 1));
	const branchB = base.replace(row(D, 2), "");
	const mergedText = branchA.replace(row(D, 2), "");
	if (branchB.replace(row(C, 2), row(C, 1)) !== mergedText) {
		failed++;
		console.error("✗ self-test: the two branch edits did not commute (the merge case is mis-built)");
	}
	try {
		const merged = evaluate(new Map([[C, 'toast.success("a");'], [D, "const clean = 1;"]]), parseLedger(mergedText));
		if (merged.violations.length || merged.mismatches.length || merged.stale.length) {
			failed++;
			console.error("✗ self-test: two independent row edits merged together did not pass");
		}
	} catch (err) {
		failed++;
		console.error(`✗ self-test: the merged ledger did not parse: ${err instanceof Error ? err.message : String(err)}`);
	}
	// The ratchet survives: the merged ledger still refuses a count going back up.
	if (evaluate(new Map([[C, two]]), parseLedger(mergedText)).mismatches[0]?.got !== 2) {
		failed++;
		console.error("✗ self-test: a count above its row passed after the merge");
	}
	const malformed = [
		["a stored totals block", `totals:\n  F3: 2\n${good}`],
		["no entries", `  - rule: F3\n    file: ${C}\n    count: 1\n    reason: r\n`],
		["entries twice", "entries: []\nentries: []\n"],
		["content after []", `entries: []\n  - rule: F3\n`],
		["a missing count", `entries:\n  - rule: F3\n    file: ${C}\n    reason: r\n`],
		["an unknown rule", `entries:\n  - rule: F8\n    file: ${C}\n    count: 1\n    reason: r\n`],
		["neither reason nor lifts", `entries:\n  - rule: F3\n    file: ${C}\n    count: 1\n`],
		["both reason and lifts", `entries:\n  - rule: F3\n    file: ${C}\n    count: 1\n    reason: r\n    lifts: "#1"\n`],
		["a lifts with no issue", `entries:\n  - rule: F3\n    file: ${C}\n    count: 1\n    lifts: later\n`],
		["an unknown lane", `entries:\n  - rule: F3\n    file: ${C}\n    count: 1\n    lifts: "#1"\n    lane: billing\n`],
		["a zero count", `entries:\n  - rule: F3\n    file: ${C}\n    count: 0\n    reason: r\n`],
		["a duplicate row", `entries:\n  - rule: F3\n    file: ${C}\n    count: 1\n    reason: r\n  - rule: F3\n    file: ${C}\n    count: 1\n    reason: s\n`],
		["a mis-indented field", `entries:\n  - rule: F3\n   file: ${C}\n    count: 1\n    reason: r\n`],
	];
	for (const [name, text] of malformed) {
		let threw = false;
		try {
			parseLedger(text);
		} catch {
			threw = true;
		}
		if (!threw) {
			failed++;
			console.error(`✗ self-test: parseLedger accepted ${name}`);
		}
	}
	// The real ledger parses and every row names a file this guard reads.
	try {
		const real = parseLedger(readFileSync(join(ROOT, LEDGER), "utf8"));
		for (const e of real.entries) {
			const readable = e.rule === "F5" ? inCatalogueScope(e.file) : inSourceScope(e.file);
			if (!readable) {
				failed++;
				console.error(`✗ self-test: ledger row ${e.rule} ${e.file} is outside what that rule reads`);
			}
		}
		// Mutate the real tree ONCE: one new literal toast in a file no row covers must fail, against
		// the real ledger. A guard that passes this is blind, whatever the cases above said.
		const fresh = "apps/console/components/__self_test__/fresh.tsx";
		const mutated = evaluate(new Map([[fresh, 'toast.success("Saved");']]), real);
		if (mutated.violations.length !== 1 || mutated.violations[0].rule !== "F3") {
			failed++;
			console.error("✗ self-test: one mutation against the real ledger did not fail");
		}

	} catch (err) {
		failed++;
		console.error(`✗ self-test: ${LEDGER} does not parse: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (failed) {
		console.error(`check-feedback --self-test: ${failed} failure(s)`);
		return 1;
	}
	console.log("✓ check-feedback --self-test: every case behaves");
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	const path = join(ROOT, LEDGER);
	let ledger;
	try {
		ledger = parseLedger(readFileSync(path, "utf8"));
	} catch (err) {
		console.error(`✗ check-feedback: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
	const files = new Map(trackedSources(ROOT));
	process.exit(report(evaluate(files, ledger), files.size, deriveTotals(ledger.entries)));
}
