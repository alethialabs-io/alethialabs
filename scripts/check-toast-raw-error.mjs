#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Fails when console UI code puts an error's raw text in a toast (#6952, spec console-route-finish.md
// §6.4 G1).
//
// WHY THIS EXISTS. A toast is the sentence a person reads when something went wrong, and an error's
// `.message` is not written for them. From a server action in production it is Next's redaction ("An
// error occurred in the Server Components render…", #4644); from a validator it is a schema path; from
// a fetch it is "Failed to fetch". The console has one failure path that turns every outcome into a
// human sentence — `useActionMutation` (apps/console/lib/actions/use-action-mutation.ts) with
// `describeActionError` — and a `toast.error(e.message)` written beside it bypasses that path.
//
// WHAT IS MATCHED, in every file this reads (comments are stripped first; strings are not):
//   · a call of `toast(` or `toast.<method>(` — `error`, `warning`, `info`, `success`, `message`,
//     `promise`, any method, across line breaks — or of `notify.done(`, `notify.problem(` or
//     `notify.undoable(` (`@repo/ui/notify`, which replaces sonner in screens, #10094: without it,
//     moving a call from sonner to notify would carry a raw message past this guard unseen) —
//     whose ARGUMENT LIST contains `.message` as a
//     property read (`e.message`, `err?.message`, `error.message ?? "…"`, `(e as Error).message`,
//     a `.message` inside a `toast.promise` option's callback). The argument list is the text between
//     the call's `(` and its matching `)`, with strings and template literals honoured, so a
//     `.message` inside a nested call's arguments counts — it is still in the same call.
//
// WHAT IS DELIBERATELY NOT MATCHED, so nobody reads this as more than it is (spec: "does not see a
// message stored in a variable first"):
//   · `const m = e.message; toast.error(m)` — the guard reads the call, not where its value came from;
//   · `toast.error(describe(e))` where `describe` reads `.message` in another function or file;
//   · a `.message` property of a value that is NOT an error (`outcome.message` on a typed result whose
//     text we wrote). The source text cannot tell the two apart, so each such call is a ledger entry
//     with its reason — that is the point of the ledger, and why it is checked in both directions;
//   · the word `message` in a string (`"see the message below"`) or a bare identifier `message`;
//   · `toast` bound to another name (`import { toast as say }`), `notify` bound to another name, and
//     any toast library's call not spelled `toast`;
//   · a message that does not reach a toast: a `Notice`'s children, a `RegionNotice`'s `say`, a form
//     error. Those are region surfaces, and what they show is a review question;
//   · tests, e2e, `lib/` and every directory outside app/, components/ and hooks/ — the rule is about
//     what a page renders, and the spec scopes it to those three.
// The comment stripper is the tokenizer from check-single-keydown.mjs: an apostrophe in JSX text can
// be misread as a quote. A misread that opens a string hides text, so a `.message` on the rest of
// THAT line can be missed; a quote string is closed at its line's end, so no misread outlives it.
//
// THE LEDGER is scripts/toast-raw-error-allowlist.yaml, with TWO kinds of entry, as in
// apps/console/shared-surface-allowlist.yaml:
//   · `reason:` — a DECISION that the `.message` in this file's toasts is text we wrote (a typed
//     result's message), not an error's;
//   · `lifts:`  — measured drift: a raw error toast that the named board issue removes. It is debt,
//     not a decision, so it must name the issue that pays it.
// An entry is `{ file, count, reason | lifts }`: the number of matching calls in that file. It is
// checked in BOTH directions and exactly — a file with more calls than its entry fails (a new raw
// toast), a file with fewer fails too (lower the count, or delete the entry), and an entry for a file
// with none fails as stale. Parsed strictly: a line the parser does not recognise fails, so a
// malformed ledger cannot read as an empty one.
//
// Usage:  node scripts/check-toast-raw-error.mjs [--self-test]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "scripts/toast-raw-error-allowlist.yaml";

/** The directories read, relative to the repo root. */
export const SCANNED_DIRS = ["apps/console/app/", "apps/console/components/", "apps/console/hooks/"];

const FIX =
	"run the action through useActionMutation (lib/actions/use-action-mutation.ts), which toasts describeActionError's sentence, or write the sentence yourself; never show an error's own text";

const EXTS = /\.(ts|tsx|js|jsx|mjs)$/;

/** Is this tracked path one the guard reads (by location alone)? */
export function inScope(path) {
	if (!EXTS.test(path)) return false;
	if (!SCANNED_DIRS.some((d) => path.startsWith(d))) return false;
	if (/(^|\/)(tests|e2e|__tests__|node_modules)\//.test(path)) return false;
	if (/\.(test|spec)\.[a-z]+$/.test(path)) return false;
	if (/\.d\.ts$/.test(path)) return false;
	return true;
}

/**
 * Removes `//` and `/* *\/` comments, keeping string and template-literal contents (a template's
 * `${…}` is code). Line breaks are kept so reported line numbers stay right. A quote string that
 * reaches a newline is closed there, which bounds the damage of a misread regex literal to a line.
 * (The same tokenizer as scripts/check-single-keydown.mjs.)
 */
export function stripComments(src) {
	let out = "";
	const stack = ["code"];
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		const next = src[i + 1];
		const top = stack[stack.length - 1];
		if (top === "code") {
			if (ch === "/" && next === "/") {
				while (i < src.length && src[i] !== "\n") i++;
				continue;
			}
			if (ch === "/" && next === "*") {
				const end = src.indexOf("*/", i + 2);
				const stop = end === -1 ? src.length : end + 2;
				out += src.slice(i, stop).replace(/[^\n]/g, "");
				i = stop;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") stack.push(ch);
			else if (ch === "{" && stack.length > 1) stack.push("code");
			else if (ch === "}" && stack.length > 1) stack.pop();
			out += ch;
			i++;
			continue;
		}
		if (ch === "\\") {
			out += src.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (top === "`" && ch === "$" && next === "{") {
			stack.push("code");
			out += "${";
			i += 2;
			continue;
		}
		if (ch === top) stack.pop();
		else if (ch === "\n" && top !== "`") stack.pop();
		out += ch;
		i++;
	}
	return out;
}

/**
 * The argument list of the call whose `(` is at `open`, with the contents of strings blanked to
 * spaces (a template's `${…}` kept, since that is code). Returns null when the parenthesis never
 * closes — a file that does not parse is reported by the type-check, not here.
 */
export function callArguments(code, open) {
	let depth = 0;
	let out = "";
	const stack = ["code"];
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		const top = stack[stack.length - 1];
		if (top === "code") {
			if (ch === '"' || ch === "'" || ch === "`") {
				stack.push(ch);
				out += " ";
				continue;
			}
			if (ch === "{" && stack.length > 1) stack.push("code");
			else if (ch === "}" && stack.length > 1) stack.pop();
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) return out.slice(1);
			}
			out += ch;
			continue;
		}
		if (ch === "\\") {
			out += "  ";
			i++;
			continue;
		}
		if (top === "`" && ch === "$" && code[i + 1] === "{") {
			stack.push("code");
			out += "${";
			i++;
			continue;
		}
		if (ch === top || (ch === "\n" && top !== "`")) stack.pop();
		out += ch === "\n" ? "\n" : " ";
	}
	return null;
}

/**
 * A toast call: `toast(` or `toast.<method>(`, or `notify.done|problem|undoable(`, not a property of
 * something else (`x.toast(`, `x.notify.done(`).
 */
const TOAST_CALL =
	/(?<![\w$.])(?:toast\s*(?:\.\s*[A-Za-z_$][\w$]*\s*)?|notify\s*\.\s*(?:done|problem|undoable)\s*)\(/g;
/** A `.message` property read (optional chaining and `!` included), not `.messages` or `.messageId`. */
const MESSAGE_READ = /(?:\?\.|\.)\s*message(?![\w$])/;

/** The 1-based line of an offset in a text. */
function lineAt(text, offset) {
	let n = 1;
	for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) n++;
	return n;
}

/** Findings for one source text, ignoring scope: `{ line, text }` for every matching toast call. */
export function findRawToasts(src) {
	const code = stripComments(src);
	const raw = src.split("\n");
	const out = [];
	for (const m of code.matchAll(TOAST_CALL)) {
		const open = m.index + m[0].length - 1;
		const args = callArguments(code, open);
		if (args === null || !MESSAGE_READ.test(args)) continue;
		const line = lineAt(code, m.index);
		out.push({ line, text: (raw[line - 1] ?? "").trim() });
	}
	return out;
}

/** Findings for one tracked file: none when it is out of scope. */
export function scanSource(path, src) {
	return inScope(path) ? findRawToasts(src) : [];
}

/**
 * Applies the ledger to a set of files. A file with findings and no entry: each finding is a
 * violation. A file whose finding count differs from its entry's: a `count` mismatch. An entry for a
 * file with no findings: stale.
 */
export function evaluate(files, ledger) {
	const violations = [];
	const mismatches = [];
	const used = new Set();
	for (const [path, src] of files) {
		const found = scanSource(path, src);
		if (found.length === 0) continue;
		const index = ledger.findIndex((e) => e.file === path);
		if (index < 0) {
			for (const f of found) violations.push({ path, ...f });
			continue;
		}
		used.add(index);
		const entry = ledger[index];
		if (entry.count !== found.length) mismatches.push({ path, want: entry.count, got: found.length, found });
	}
	const stale = ledger.filter((_, i) => !used.has(i));
	return { violations, mismatches, stale };
}

/**
 * Parses the ledger YAML — the one shape the file documents, nothing more. Throws on any line it does
 * not recognise, on an entry missing `file` or `count`, on one with neither or both of `reason` and
 * `lifts`, on a `lifts` that names no issue, and on a duplicate file.
 */
export function parseLedger(text) {
	const entries = [];
	let sawKey = false;
	let inline = false;
	let current = null;
	const finish = () => {
		if (!current) return;
		for (const k of ["file", "count"]) {
			if (current[k] === undefined) throw new Error(`ledger entry is missing "${k}": ${JSON.stringify(current)}`);
		}
		if ((current.reason === undefined) === (current.lifts === undefined)) {
			throw new Error(`ledger entry needs exactly one of "reason" and "lifts": ${current.file}`);
		}
		if (current.lifts !== undefined && !/^#[1-9][0-9]*$/.test(current.lifts)) {
			throw new Error(`ledger entry's "lifts" must name one issue as #<n>: ${current.file}`);
		}
		if (!/^[1-9][0-9]*$/.test(current.count)) throw new Error(`ledger entry's "count" is not a positive integer: ${current.file}`);
		current.count = Number(current.count);
		if (entries.some((e) => e.file === current.file)) throw new Error(`ledger lists ${current.file} twice`);
		entries.push(current);
		current = null;
	};
	text.split("\n").forEach((rawLine, n) => {
		const line = rawLine.replace(/\s+$/, "");
		if (line === "" || /^\s*#/.test(line)) return;
		const where = `${LEDGER}:${n + 1}`;
		if (!sawKey) {
			const top = /^entries:\s*(\[\])?$/.exec(line);
			if (!top) throw new Error(`${where}: expected "entries:" — got ${JSON.stringify(line)}`);
			sawKey = true;
			inline = top[1] !== undefined;
			return;
		}
		if (inline) throw new Error(`${where}: "entries: []" is empty, but a line follows it`);
		const field = /^ {2}(- | {2})(file|count|reason|lifts):\s+(.+)$/.exec(line);
		if (!field) throw new Error(`${where}: not an entry field — ${JSON.stringify(line)}`);
		if (field[1] === "- ") {
			finish();
			current = {};
		} else if (!current) throw new Error(`${where}: a field before any "- " entry`);
		if (current[field[2]] !== undefined) throw new Error(`${where}: "${field[2]}" given twice`);
		current[field[2]] = field[3].replace(/^(["'])(.*)\1$/, "$2");
	});
	finish();
	if (!sawKey) throw new Error(`${LEDGER}: no "entries:" key`);
	return entries;
}

/** The tracked files this guard reads, with their contents. */
function trackedSources(root) {
	const listed = execFileSync("git", ["ls-files", "-z", ...SCANNED_DIRS], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
		.toString()
		.split("\0")
		.filter((p) => p && inScope(p));
	return listed.map((p) => [p, readFileSync(join(root, p), "utf8")]);
}

/** Prints the result and returns the exit code. */
function report({ violations, mismatches, stale }, scanned) {
	for (const v of violations) console.error(`✗ ${v.path}:${v.line}  ${v.text}\n    ${FIX}`);
	for (const m of mismatches) {
		const where = m.found.map((f) => f.line).join(", ");
		const what =
			m.got > m.want
				? `has ${m.got} raw-error toast(s), its ledger entry allows ${m.want} — ${FIX}`
				: `has ${m.got} raw-error toast(s), its ledger entry still says ${m.want} — lower the count in ${LEDGER}`;
		console.error(`✗ ${m.path} (lines ${where}) ${what}`);
	}
	for (const s of stale) console.error(`✗ stale ledger entry: ${s.file} has no raw-error toast any more — delete it from ${LEDGER}`);
	if (violations.length || mismatches.length || stale.length) {
		console.error(
			`\ncheck-toast-raw-error: ${violations.length} new raw-error toast(s), ${mismatches.length} count mismatch(es), ${stale.length} stale entr(ies).`,
		);
		return 1;
	}
	console.log(`✓ check-toast-raw-error: ${scanned} console files, no unrecorded raw-error toast`);
	return 0;
}

/** Each case is [description, source, expected finding count]. The exit code is the test. */
function selfTest() {
	const C = "apps/console/components/x.tsx";
	const cases = [
		["toast.error(e.message)", "toast.error(e.message);", 1],
		["a ternary on Error", 'toast.error(e instanceof Error ? e.message : "Something went wrong");', 1],
		["optional chaining", 'toast.error(err?.message ?? "x");', 1],
		["a bare toast call", "toast(error.message);", 1],
		["toast.warning across lines", "toast.warning(\n\t\tw.message,\n\t);", 1],
		["inside a template literal's expression", "toast.error(`Failed: ${e.message}`);", 1],
		["a toast.promise error callback", "toast.promise(p, { loading: \"…\", error: (e) => e.message });", 1],
		["a cast", "toast.error((e as Error).message);", 1],
		["inside a nested call's arguments", "toast.error(String(e.message));", 1],
		["two calls on one line", "toast.error(a.message); toast.info(b.message);", 2],
		["a spaced method", "toast . error ( e.message );", 1],
		["notify.problem with a raw message", "notify.problem(e.message, { subject: \"x\" });", 1],
		["notify.done with a raw message", "notify.done(`Saved: ${err?.message}`, { subject: \"x\" });", 1],
		["notify.undoable with a raw message", "notify.undoable(e.message, { subject: \"x\", undo });", 1],
		// Negative controls: these must stay silent.
		["toast.message with a literal is a method, not a read", 'toast.message("Saved.");', 0],
		["toast.message(CONSTANT)", "toast.message(SETUP_PROCESSING_MESSAGE);", 0],
		["a message stored first (the stated boundary)", "const m = e.message;\ntoast.error(m);", 0],
		["the word in a string", 'toast.error("see the .message below");', 0],
		["the word in a template's text", "toast.error(`read .message here`);", 0],
		["a bare identifier named message", "toast.error(message);", 0],
		[".messages is another property", "toast.error(errors.messages[0]);", 0],
		[".messageId is another property", "toast.error(t(e.messageId));", 0],
		["a .message after the call closes", 'toast.error("x"); log(e.message);', 0],
		["a line comment", "// toast.error(e.message)", 0],
		["a block comment", "/* toast.error(e.message) */ const a = 1;", 0],
		["another receiver's toast method", "ui.toast(e.message);", 0],
		["notify.dismiss reads no message", "notify.dismiss(e.message);", 0],
		["another receiver's notify", "ui.notify.problem(e.message, { subject: \"x\" });", 0],
		["notify.problem with a catalogue sentence", 'notify.problem(t("failed"), { subject: "x" });', 0],
		["an identifier ending in toast", "mytoast(e.message);", 0],
	];
	let failed = 0;
	for (const [name, src, want] of cases) {
		const got = findRawToasts(src).length;
		if (got !== want) {
			failed++;
			console.error(`✗ self-test: ${name}: got ${got}, want ${want}`);
		}
	}
	const lined = findRawToasts("a;\n\ntoast.error(\n  e.message,\n);")[0];
	if (lined?.line !== 3) {
		failed++;
		console.error(`✗ self-test: reported line ${lined?.line}, want 3 (the call's line)`);
	}
	// Scope.
	const scoped = [
		["apps/console/app/x/page.tsx", true],
		["apps/console/components/x.tsx", true],
		["apps/console/hooks/use-x.ts", true],
		["apps/console/lib/actions/use-action-mutation.ts", false],
		["apps/console/tests/x.test.tsx", false],
		["apps/console/components/x.test.tsx", false],
		["apps/console/e2e/flows/x.spec.ts", false],
		["apps/console/components/x.css", false],
		["packages/ui/src/x.tsx", false],
	];
	for (const [path, want] of scoped) {
		if (inScope(path) !== want) {
			failed++;
			console.error(`✗ self-test: inScope(${path}) is ${!want}, want ${want}`);
		}
	}
	// The ledger: an exact count passes, more fails, fewer fails, an unused entry is stale.
	const two = "toast.error(a.message);\ntoast.error(b.message);";
	const ledger = [{ file: C, count: 2, reason: "test" }];
	const exact = evaluate(new Map([[C, two]]), ledger);
	if (exact.violations.length || exact.mismatches.length || exact.stale.length) {
		failed++;
		console.error("✗ self-test: an exact ledger count did not pass");
	}
	const more = evaluate(new Map([[C, `${two}\ntoast.info(c.message);`]]), ledger);
	if (more.mismatches.length !== 1 || more.mismatches[0].got !== 3) {
		failed++;
		console.error("✗ self-test: a third call did not exceed the ledger");
	}
	const fewer = evaluate(new Map([[C, "toast.error(a.message);"]]), ledger);
	if (fewer.mismatches.length !== 1 || fewer.mismatches[0].got !== 1) {
		failed++;
		console.error("✗ self-test: a removed call did not fail the stale count");
	}
	if (evaluate(new Map([[C, "const a = 1;"]]), ledger).stale.length !== 1) {
		failed++;
		console.error("✗ self-test: an entry for a clean file was not reported stale");
	}
	if (evaluate(new Map([[C, two]]), []).violations.length !== 2) {
		failed++;
		console.error("✗ self-test: an unrecorded file did not report each call");
	}
	// The parser: the empty form, both entry kinds, and every malformed shape must throw.
	const parsed = parseLedger(
		`# c\nentries:\n  - file: ${C}\n    count: 2\n    reason: "a decision"\n  - file: apps/console/app/y.tsx\n    count: 1\n    lifts: "#123"\n`,
	);
	if (
		parsed.length !== 2 ||
		parsed[0].count !== 2 ||
		parsed[0].reason !== "a decision" ||
		parsed[1].lifts !== "#123" ||
		parseLedger("entries: []\n").length !== 0
	) {
		failed++;
		console.error("✗ self-test: parseLedger misread a well-formed ledger");
	}
	const malformed = [
		["no entries key", "# only a comment\n"],
		["content after []", `entries: []\n  - file: ${C}\n`],
		["a missing count", `entries:\n  - file: ${C}\n    reason: r\n`],
		["neither reason nor lifts", `entries:\n  - file: ${C}\n    count: 1\n`],
		["both reason and lifts", `entries:\n  - file: ${C}\n    count: 1\n    reason: r\n    lifts: "#1"\n`],
		["a lifts that names no issue", `entries:\n  - file: ${C}\n    count: 1\n    lifts: later\n`],
		["a zero count", `entries:\n  - file: ${C}\n    count: 0\n    reason: r\n`],
		["a mis-indented field", `entries:\n  - file: ${C}\n   count: 1\n    reason: r\n`],
		["a duplicate file", `entries:\n  - file: ${C}\n    count: 1\n    reason: r\n  - file: ${C}\n    count: 1\n    reason: s\n`],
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
	// The real ledger parses, and every entry names a file the guard reads.
	try {
		for (const e of parseLedger(readFileSync(join(ROOT, LEDGER), "utf8"))) {
			if (!inScope(e.file)) {
				failed++;
				console.error(`✗ self-test: ledger entry ${e.file} is outside the scanned scope`);
			}
		}
	} catch (err) {
		failed++;
		console.error(`✗ self-test: ${LEDGER} does not parse: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (failed) {
		console.error(`check-toast-raw-error --self-test: ${failed} failure(s)`);
		return 1;
	}
	console.log("✓ check-toast-raw-error --self-test: every case behaves");
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	let ledger;
	try {
		ledger = parseLedger(readFileSync(join(ROOT, LEDGER), "utf8"));
	} catch (err) {
		console.error(`✗ check-toast-raw-error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
	const files = new Map(trackedSources(ROOT));
	process.exit(report(evaluate(files, ledger), files.size));
}
