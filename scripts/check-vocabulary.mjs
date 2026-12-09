#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Fails when console copy uses a word the console's vocabulary rejects (#6957, spec
// console-route-finish.md §6.4 G5).
//
// WHY THIS EXISTS. apps/console/lib/copy/vocabulary.ts (#6760) gives every concept one word and
// lists, per concept, the words the console does not use for it: the design surface is
// "Architecture", not "canvas"; a connected account is a "cloud account", not an "identity"; the
// auth verbs are "Sign in"/"Sign out", not "Log in". Typed per screen, those words drift, and a user
// reading two of them is told the product is two products. Nothing read the console's copy for a
// rejected word until this.
//
// WHERE THE WORDS COME FROM. The banned phrases are not typed here: they are every `not` entry of
// `VOCABULARY` in vocabulary.ts, loaded by transpiling that file with the repo's TypeScript. A word
// added to or dropped from a row there changes what this reads, and a ledger entry for a dropped
// word goes stale and fails. The run refuses a vocabulary with no rejected word at all, so a file
// that moved or stopped exporting the table cannot pass green over nothing.
//
// HOW A PHRASE MATCHES, derived from how vocabulary.ts writes it — no per-word table lives here:
//   · whole words only (a letter, digit or `_` on either side stops it, so "teammate" and "steam"
//     are not "team"; a hyphen does not, so "Team-scoped" is);
//   · a phrase written with a capital letter ("Apply", "Provisioning", "Integrations", "Log in")
//     names a LABEL, and matches only where the copy starts it with that capital: "Apply now"
//     matches, "terms apply" does not. The rest of the phrase is matched in any case ("Log Out"
//     matches "Log out");
//   · a phrase written in lower case is a noun and matches in any case ("canvas", "Canvas") —
//     EXCEPT when that word in another case is one of the same row's own labels: the row then
//     distinguishes the two by case, so the phrase matches exactly ("fabric" matches, the label
//     "Fabric" does not);
//   · a lower-case phrase's last word also matches its plural (`s`, or `ies` for a consonant +
//     `y`: "identities"). A label is matched as written, with no plural — "Applies to" is a verb,
//     not the label "Apply";
//   · the words of a phrase match across any run of white space, so JSX text wrapped over two
//     lines is still read as one phrase.
//
// WHAT IS READ, structurally (a TypeScript parse, not a regular expression over the file):
//   · JSX text, and every string literal or template literal WITHOUT a `${}` — a JSX attribute
//     value, an object's `label:`, a constant — in tracked `.ts/.tsx/.js/.jsx/.mjs` files under
//     apps/console/app/ and apps/console/components/ (the spec's scope);
//   · every string VALUE in the English message catalogues, apps/console/i18n/messages/en/*.json —
//     the copy those components render through next-intl, moved there so the console can speak
//     Bulgarian. Without this, moving a string into a catalogue would have hidden it from the
//     guard. The Bulgarian catalogues are not read: the rejected words are English.
//
// WHAT IS DELIBERATELY NOT READ, so nobody reads this as more than it is:
//   · a template literal with a `${}` (spec: "does not read interpolated strings") and any string
//     put together at run time — "Log" + " in" is invisible;
//   · server-built strings (spec): apps/console/app/api/ and apps/console/app/server/ (API bodies,
//     server-action errors, agent system prompts) and every `route.ts`. Text the server sends that a
//     page then renders is not seen here;
//   · a literal shaped like a key rather than copy: no white space and all one case
//     (`"team"`, `"canvas"`, `"PROCESSING"`, `"cloud-identity"`). That also skips a one-word,
//     all-lower-case label — `label: "canvas"` is not read — which is the price of not reading
//     every enum value and route segment as copy;
//   · class lists: a `className`/`class` attribute's value and the arguments of `cn`, `clsx`,
//     `classNames`, `cva`, `twMerge`, `twJoin` ("workspace-rail h-full" is a class, not copy). A
//     class list assigned to a variable first and passed in later is read, and matches only if a
//     class name is a whole rejected word;
//   · module specifiers (`import`/`export … from`, `import()`, `require()`) and literal TYPES
//     (`type K = "team"`);
//   · comments, identifiers, file and directory names (components/design-project/canvas/ is a path);
//   · hooks/, lib/, tests, e2e, `*.test.*`, `*.spec.*`, `.d.ts`, and every other app or package;
//   · MEANING. Several rejected words are ordinary English with other correct uses — "team" is
//     also the Teams object and Microsoft Teams, "identity" is also an identity provider, "apply"
//     is also Terraform's verb. vocabulary.ts says so itself: "a match is a question, not a
//     verdict". This finds the question; the ledger records each answer.
//
// THE LEDGER is scripts/vocabulary-allowlist.yaml, with TWO kinds of entry, as in
// apps/console/shared-surface-allowlist.yaml:
//   · `reason:` — a DECISION that the word, in this file, is a correct use (another concept, a
//     third party's own term, ordinary English about people);
//   · `lifts:`  — measured drift: copy that uses the rejected word for the concept, which the named
//     board issue replaces. It is debt, not a decision, so it must name the issue that pays it.
// An entry is `{ file, phrase, count, reason | lifts }`: how many times that phrase matches in that
// file. It is checked in BOTH directions and exactly — more matches fail (new copy), fewer fail
// too (lower the count, or delete the entry), and an entry that matches nothing fails as stale
// (including one whose phrase left vocabulary.ts). Parsed strictly: a line the parser does not
// recognise fails, so a malformed ledger cannot read as an empty one.
//
// Usage:  node scripts/check-vocabulary.mjs [--self-test]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "scripts/vocabulary-allowlist.yaml";
const VOCABULARY_FILE = "apps/console/lib/copy/vocabulary.ts";

/** The directories read, relative to the repo root. */
export const SCANNED_DIRS = ["apps/console/app/", "apps/console/components/"];
/** Server-built strings inside the scanned directories, which the spec leaves out. */
export const SERVER_DIRS = ["apps/console/app/api/", "apps/console/app/server/"];
/** The English message catalogues: copy the scanned components render through `useTranslations`. */
export const CATALOGUE_DIR = "apps/console/i18n/messages/en/";

const FIX = `use the console's word for this concept — import it from ${VOCABULARY_FILE} — or, when the word means something else here, record why in ${LEDGER}`;

const EXTS = /\.(ts|tsx|js|jsx|mjs)$/;

/** Is this tracked path one the guard reads (by location alone)? */
export function inScope(path) {
	if (path.startsWith(CATALOGUE_DIR) && /^[^/]+\.json$/.test(path.slice(CATALOGUE_DIR.length))) return true;
	if (!EXTS.test(path)) return false;
	if (!SCANNED_DIRS.some((d) => path.startsWith(d))) return false;
	if (SERVER_DIRS.some((d) => path.startsWith(d))) return false;
	if (/(^|\/)route\.[a-z]+$/.test(path)) return false;
	if (/(^|\/)(tests|e2e|__tests__|node_modules)\//.test(path)) return false;
	if (/\.(test|spec)\.[a-z]+$/.test(path)) return false;
	if (/\.d\.ts$/.test(path)) return false;
	return true;
}

/** The repo's TypeScript compiler, resolved from the repo root (a root devDependency). */
export function loadTypeScript(root = ROOT) {
	return createRequire(join(root, "package.json"))("typescript");
}

/**
 * Loads `VOCABULARY` from vocabulary.ts: transpiled with the repo's TypeScript and imported from a
 * data URL, which works on every Node the repo runs and prints no type-stripping warning. The file
 * is import-free by its own rule, so the module needs nothing resolved.
 */
export async function loadVocabulary(ts, root = ROOT) {
	const source = readFileSync(join(root, VOCABULARY_FILE), "utf8");
	const { outputText } = ts.transpileModule(source, {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
	});
	const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
	return mod.VOCABULARY;
}

/** Escapes a string for use inside a regular expression. */
function escapeRe(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds the matcher for one rejected phrase, from how the vocabulary writes it and the labels of
 * its row (see the header: capital = label form, lower case = any case unless a label differs from
 * it only by case, plural on the last word, any white space between words).
 */
export function phraseMatcher(phrase, labels) {
	const capital = /^\p{Lu}/u.test(phrase);
	const words = phrase.trim().split(/\s+/);
	const last = words.pop() ?? "";
	// A label is matched as written; only a noun takes a plural ("Applies to" is not the label "Apply").
	const lastRe = capital
		? escapeRe(last)
		: /[^aeiou]y$/i.test(last)
			? `(?:${escapeRe(last)}|${escapeRe(last.slice(0, -1))}ies)`
			: `${escapeRe(last)}s?`;
	const body = [...words.map(escapeRe), lastRe].join("\\s+");
	const exact = labels.some((l) => l !== phrase && l.toLowerCase() === phrase.toLowerCase());
	const re = new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, exact ? "gu" : "giu");
	return {
		phrase,
		/** Every match of the phrase in a text, as offsets. */
		matches(text) {
			const out = [];
			for (const m of text.matchAll(re)) {
				if (capital && !/^\p{Lu}/u.test(m[0])) continue;
				out.push(m.index);
			}
			return out;
		},
	};
}

/** One matcher per rejected phrase of the vocabulary, refusing a malformed table. */
export function bannedPhrases(vocabulary) {
	if (!Array.isArray(vocabulary)) throw new Error(`${VOCABULARY_FILE} does not export a VOCABULARY array`);
	const out = [];
	const seen = new Set();
	for (const row of vocabulary) {
		if (!row || !Array.isArray(row.not) || !Array.isArray(row.labels)) {
			throw new Error(`${VOCABULARY_FILE}: a VOCABULARY row has no "not" or "labels" list: ${JSON.stringify(row)}`);
		}
		for (const phrase of row.not) {
			if (typeof phrase !== "string" || phrase.trim() === "") throw new Error(`${VOCABULARY_FILE}: row ${row.id} has an empty rejected word`);
			if (seen.has(phrase)) continue;
			seen.add(phrase);
			out.push(phraseMatcher(phrase, row.labels));
		}
	}
	if (out.length === 0) throw new Error(`${VOCABULARY_FILE}: VOCABULARY rejects no word — this check would read nothing`);
	return out;
}

/** A literal shaped like a key, not copy: no white space, and all one case. */
export function isKeyShaped(text) {
	return !/\s/.test(text) && (text === text.toLowerCase() || text === text.toUpperCase());
}

/** Is this string literal a module specifier or a literal type, rather than a value? */
function isSpecifierOrType(ts, node) {
	const parent = node.parent;
	if (!parent) return false;
	if (ts.isLiteralTypeNode(parent)) return true;
	if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return true;
	if (ts.isExternalModuleReference(parent)) return true;
	if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
		if (parent.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
		if (ts.isIdentifier(parent.expression) && parent.expression.text === "require") return true;
	}
	return false;
}

/** Call names whose string arguments are class lists, not copy. */
const CLASS_FNS = new Set(["cn", "clsx", "classNames", "cva", "twMerge", "twJoin"]);

/**
 * Is this string literal a CSS class list: the value of a `className`/`class` JSX attribute, or an
 * argument of a class-joining call (`cn(…)`, `clsx(…)`, `cva(…)`), at any depth below it?
 */
function isClassList(ts, node) {
	for (let n = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
		if (ts.isJsxAttribute(n)) return /^(className|class)$/.test(n.name.getText());
		if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && CLASS_FNS.has(n.expression.text)) return true;
		if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isFunctionLike(n)) return false;
	}
	return false;
}

/** The copy in one source text: `{ line, text }` for each JSX text and each read string literal. */
export function copyStrings(ts, path, src) {
	if (/\.json$/.test(path)) return catalogueStrings(src);
	const kind = /\.tsx$/.test(path) ? ts.ScriptKind.TSX : /\.jsx$/.test(path) ? ts.ScriptKind.JSX : /\.ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
	const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true, kind);
	const out = [];
	const visit = (node) => {
		let text = null;
		if (ts.isJsxText(node)) {
			if (!node.containsOnlyTriviaWhiteSpaces) text = node.text;
		} else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			if (!isKeyShaped(node.text) && !isSpecifierOrType(ts, node) && !isClassList(ts, node)) text = node.text;
		}
		if (text !== null) out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text });
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
}

/**
 * The copy in one message catalogue: `{ line, text }` for every string value, at any depth. Keys are
 * not copy. The line is found by walking the parsed tree alongside the text, so a value that repeats
 * reports each of its own lines.
 */
export function catalogueStrings(src) {
	const out = [];
	const lineOf = (offset) => src.slice(0, offset).split("\n").length;
	let cursor = 0;
	const walk = (value) => {
		if (typeof value === "string") {
			const at = src.indexOf(JSON.stringify(value), cursor);
			if (at >= 0) cursor = at + 1;
			out.push({ line: at >= 0 ? lineOf(at) : 0, text: value });
			return;
		}
		if (value && typeof value === "object") for (const child of Object.values(value)) walk(child);
	};
	walk(JSON.parse(src));
	return out;
}

/** Findings for one source text, ignoring scope: `{ phrase, line, text }` per match. */
export function findBanned(ts, path, src, phrases) {
	const out = [];
	for (const { line, text } of copyStrings(ts, path, src)) {
		for (const p of phrases) {
			for (const _ of p.matches(text)) out.push({ phrase: p.phrase, line, text: text.replace(/\s+/g, " ").trim() });
		}
	}
	return out;
}

/**
 * Applies the ledger to a set of files. Findings are grouped by (file, phrase). A group with no
 * entry: each finding is a violation. A group whose size differs from its entry's count: a
 * mismatch. An entry with no group: stale.
 */
export function evaluate(ts, files, ledger, phrases) {
	const violations = [];
	const mismatches = [];
	const used = new Set();
	for (const [path, src] of files) {
		if (!inScope(path)) continue;
		const groups = new Map();
		for (const f of findBanned(ts, path, src, phrases)) {
			if (!groups.has(f.phrase)) groups.set(f.phrase, []);
			groups.get(f.phrase).push(f);
		}
		for (const [phrase, found] of groups) {
			const index = ledger.findIndex((e) => e.file === path && e.phrase === phrase);
			if (index < 0) {
				for (const f of found) violations.push({ path, ...f });
				continue;
			}
			used.add(index);
			if (ledger[index].count !== found.length) mismatches.push({ path, phrase, want: ledger[index].count, got: found.length, found });
		}
	}
	const stale = ledger.filter((_, i) => !used.has(i));
	return { violations, mismatches, stale };
}

/**
 * Parses the ledger YAML — the one shape the file documents, nothing more. Throws on any line it does
 * not recognise, on an entry missing `file`, `phrase` or `count`, on one with neither or both of
 * `reason` and `lifts`, on a `lifts` that names no issue, and on a duplicate (file, phrase).
 */
export function parseLedger(text) {
	const entries = [];
	let sawKey = false;
	let inline = false;
	let current = null;
	const finish = () => {
		if (!current) return;
		for (const k of ["file", "phrase", "count"]) {
			if (current[k] === undefined) throw new Error(`ledger entry is missing "${k}": ${JSON.stringify(current)}`);
		}
		if ((current.reason === undefined) === (current.lifts === undefined)) {
			throw new Error(`ledger entry needs exactly one of "reason" and "lifts": ${current.file} "${current.phrase}"`);
		}
		if (current.lifts !== undefined && !/^#[1-9][0-9]*$/.test(current.lifts)) {
			throw new Error(`ledger entry's "lifts" must name one issue as #<n>: ${current.file} "${current.phrase}"`);
		}
		if (current.reason !== undefined && current.reason.trim() === "") throw new Error(`ledger entry's "reason" is empty: ${current.file}`);
		if (!/^[1-9][0-9]*$/.test(current.count)) throw new Error(`ledger entry's "count" is not a positive integer: ${current.file} "${current.phrase}"`);
		current.count = Number(current.count);
		if (entries.some((e) => e.file === current.file && e.phrase === current.phrase)) {
			throw new Error(`ledger lists ${current.file} "${current.phrase}" twice`);
		}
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
		const field = /^ {2}(- | {2})(file|phrase|count|reason|lifts):\s+(.+)$/.exec(line);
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
	const listed = execFileSync("git", ["ls-files", "-z", ...SCANNED_DIRS, CATALOGUE_DIR], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
		.toString()
		.split("\0")
		.filter((p) => p && inScope(p));
	return listed.map((p) => [p, readFileSync(join(root, p), "utf8")]);
}

/** Prints the result and returns the exit code. */
function report({ violations, mismatches, stale }, scanned, phraseCount) {
	for (const v of violations) console.error(`✗ ${v.path}:${v.line}  "${v.phrase}" in ${JSON.stringify(v.text.slice(0, 120))}\n    ${FIX}`);
	for (const m of mismatches) {
		const where = m.found.map((f) => f.line).join(", ");
		const what =
			m.got > m.want
				? `uses "${m.phrase}" ${m.got} time(s), its ledger entry allows ${m.want} — ${FIX}`
				: `uses "${m.phrase}" ${m.got} time(s), its ledger entry still says ${m.want} — lower the count in ${LEDGER}`;
		console.error(`✗ ${m.path} (lines ${where}) ${what}`);
	}
	for (const s of stale) console.error(`✗ stale ledger entry: ${s.file} no longer uses "${s.phrase}" — delete it from ${LEDGER}`);
	if (violations.length || mismatches.length || stale.length) {
		console.error(
			`\ncheck-vocabulary: ${violations.length} unrecorded use(s) of a rejected word, ${mismatches.length} count mismatch(es), ${stale.length} stale entr(ies).`,
		);
		return 1;
	}
	console.log(`✓ check-vocabulary: ${scanned} console files, ${phraseCount} rejected phrases, no unrecorded use`);
	return 0;
}

/**
 * The self-test. A clean fixture is MUTATED once per failure shape — each mutation must produce
 * exactly the expected findings, and each negative control none. The exit code is the test.
 */
async function selfTest() {
	const ts = loadTypeScript();
	let failed = 0;
	const fail = (msg) => {
		failed++;
		console.error(`✗ self-test: ${msg}`);
	};
	// A fixed vocabulary, so the cases do not move when vocabulary.ts does.
	const phrases = bannedPhrases([
		{ id: "architecture", labels: ["Architecture"], not: ["canvas", "Open in Elench"] },
		{ id: "auth", labels: ["Sign in", "Sign out"], not: ["Log in", "Log Out"] },
		{ id: "job-action", labels: ["Plan", "Deploy", "Destroy"], not: ["Apply", "Provision"] },
		{ id: "fabric", labels: ["Fabric"], not: ["fabric"] },
		{ id: "cloud-account", labels: ["cloud account"], not: ["identity"] },
		{ id: "tenancy", labels: ["organization"], not: ["team"] },
	]);
	const F = "apps/console/components/x/page.tsx";
	const clean = [
		'import { ARCHITECTURE } from "@/lib/copy/vocabulary";',
		'const hint = "Open the Architecture page to lay out components.";',
		"export function Page() {",
		'\treturn <section title="Your projects"><p>Sign in to see your Architecture.</p></section>;',
		"}",
	].join("\n");
	const count = (src, path = F) => findBanned(ts, path, src, phrases);
	if (count(clean).length !== 0) fail(`the clean fixture is not clean: ${JSON.stringify(count(clean))}`);
	// [description, find, replace, expected phrases]
	const mutations = [
		["JSX text", "Sign in to see your Architecture.", "Open the canvas.", ["canvas"]],
		["JSX text wrapped over two lines", "Sign in to see your Architecture.", "Log\n\t\t\tOut of here.", ["Log Out"]],
		["a JSX attribute value", 'title="Your projects"', 'title="Your Canvas"', ["canvas"]],
		["copy beside a className", 'title="Your projects"', 'className="h-full" aria-label="Pan the canvas"', ["canvas"]],
		["a string constant", "Open the Architecture page", "Open in Elench", ["Open in Elench"]],
		["a template literal without ${}", '"Open the Architecture page to lay out components."', "`Provision a new network`", ["Provision"]],
		["a label form, mid-sentence", "Sign in to see", "Then Apply now to see", ["Apply"]],
		["a plural", "Sign in to see your Architecture.", "Your teams.", ["team"]],
		["a -y plural", "Sign in to see your Architecture.", "Two identities.", ["identity"]],
		["a hyphen is a boundary", "Sign in to see your Architecture.", "Team-scoped grants.", ["team"]],
		["the lower-case word the row tells apart by case", "Sign in to see your Architecture.", "The default fabric.", ["fabric"]],
		["two uses in one string", "Sign in to see your Architecture.", "The canvas and the other canvas.", ["canvas", "canvas"]],
		["two phrases in one string", "Sign in to see your Architecture.", "Log in to the canvas.", ["Log in", "canvas"]],
	];
	for (const [name, find, replace, want] of mutations) {
		if (!clean.includes(find)) {
			fail(`mutation "${name}" does not apply to the fixture`);
			continue;
		}
		const got = count(clean.replace(find, replace)).map((f) => f.phrase);
		if (JSON.stringify(got.sort()) !== JSON.stringify([...want].sort())) fail(`${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	}
	// Negative controls: each mutation must stay silent.
	const silent = [
		["a label phrase in lower case is prose", "Sign in to see your Architecture.", "Business terms apply here."],
		["a label phrase takes no plural (a verb)", "Sign in to see your Architecture.", "Applies to all."],
		["a label phrase in lower case is prose (auth)", "Sign in to see your Architecture.", "You will log in later."],
		["the label the row tells apart by case", "Sign in to see your Architecture.", "The default Fabric."],
		["a word inside a longer word", "Sign in to see your Architecture.", "Ask a teammate about the steam."],
		["an interpolated template literal", '"Open the Architecture page to lay out components."', "`Log in to ${name}`"],
		["a key-shaped literal", '"Open the Architecture page to lay out components."', '"canvas"'],
		["an upper-case key", '"Open the Architecture page to lay out components."', '"PROVISION_TEAM"'],
		["a module specifier", '"@/lib/copy/vocabulary"', '"@/components/design-project/Canvas Board"'],
		["a literal type", 'const hint = "Open the Architecture page to lay out components.";', 'type K = "The Canvas";'],
		["a dynamic import", 'const hint = "Open the Architecture page to lay out components.";', 'const m = import("./Canvas Board");'],
		["a line comment", 'const hint = "Open the Architecture page to lay out components.";', "// Open the canvas"],
		["a block comment in JSX", "Sign in to see your Architecture.", "{/* the canvas */}Sign in."],
		["a className", 'title="Your projects"', 'className="canvas-board h-full"'],
		["a cn() class list", 'title="Your projects"', 'className={cn("workspace-rail h-full", open && "team-card w-2")}'],
		["a cva() class list", 'const hint = "Open the Architecture page to lay out components.";', 'const v = cva("canvas-root flex", { variants: {} });'],
		["an identifier", 'const hint = "Open the Architecture page to lay out components.";', "const canvas = team;"],
	];
	for (const [name, find, replace] of silent) {
		if (!clean.includes(find)) {
			fail(`control "${name}" does not apply to the fixture`);
			continue;
		}
		const got = count(clean.replace(find, replace));
		if (got.length !== 0) fail(`${name}: should be silent, got ${JSON.stringify(got.map((f) => f.phrase))}`);
	}
	const lined = count('const a = 1;\n\nconst b = "Open the canvas";')[0];
	if (lined?.line !== 3) fail(`reported line ${lined?.line}, want 3`);
	if (count("const t = 'Log in';", "apps/console/components/x.ts").length !== 1) fail("a .ts file is not read");
	// Scope.
	const scoped = [
		["apps/console/app/(private)/[org]/page.tsx", true],
		["apps/console/components/x.tsx", true],
		["apps/console/components/x-copy.ts", true],
		["apps/console/app/api/jobs/route.ts", false],
		["apps/console/app/server/actions/jobs.ts", false],
		["apps/console/app/(private)/x/route.ts", false],
		["apps/console/lib/copy/vocabulary.ts", false],
		["apps/console/hooks/use-x.ts", false],
		["apps/console/tests/x.test.tsx", false],
		["apps/console/components/x.test.tsx", false],
		["apps/console/e2e/flows/x.spec.ts", false],
		["apps/console/components/x.d.ts", false],
		["apps/console/components/x.css", false],
		["packages/ui/src/x.tsx", false],
		["apps/console/i18n/messages/en/auth.json", true],
		["apps/console/i18n/messages/bg/auth.json", false],
		["apps/console/i18n/messages/en/nested/auth.json", false],
		["apps/console/i18n/messages/index.ts", false],
	];
	for (const [path, want] of scoped) if (inScope(path) !== want) fail(`inScope(${path}) is ${!want}, want ${want}`);
	// A catalogue's string VALUES are copy at any depth; its keys are not, and each value keeps its line.
	{
		const json = '{\n\t"team": {\n\t\t"lede": "Invite your team",\n\t\t"deep": { "x": "Your team" }\n\t},\n\t"b": "Your team"\n}';
		const got = catalogueStrings(json);
		if (got.length !== 3) fail(`a catalogue yields ${got.length} strings, want 3`);
		if (got.map((g) => g.line).join(",") !== "3,4,6") fail(`catalogue lines are ${got.map((g) => g.line).join(",")}, want 3,4,6`);
		if (got.some((g) => g.text === "team")) fail("a catalogue KEY is read as copy");
	}
	// The vocabulary: a table with no rejected word, or a malformed row, is refused.
	for (const [name, table] of [
		["no rows", []],
		["rows that reject nothing", [{ id: "a", labels: ["A"], not: [] }]],
		["a row with no not list", [{ id: "a", labels: ["A"] }]],
		["not an array", { VOCABULARY: [] }],
		["an empty rejected word", [{ id: "a", labels: ["A"], not: [" "] }]],
	]) {
		let threw = false;
		try {
			bannedPhrases(table);
		} catch {
			threw = true;
		}
		if (!threw) fail(`bannedPhrases accepted ${name}`);
	}
	// The ledger: an exact count passes, more fails, fewer fails, an unused entry is stale, and an
	// entry is per (file, phrase) — a second phrase in the same file is not covered by it.
	const two = 'const a = "The canvas";\nconst b = "Another canvas";';
	const ledger = [{ file: F, phrase: "canvas", count: 2, reason: "test" }];
	const run = (src, l = ledger) => evaluate(ts, new Map([[F, src]]), l, phrases);
	const exact = run(two);
	if (exact.violations.length || exact.mismatches.length || exact.stale.length) fail("an exact ledger count did not pass");
	const more = run(`${two}\nconst c = "A third canvas";`);
	if (more.mismatches.length !== 1 || more.mismatches[0].got !== 3) fail("a third use did not exceed the ledger");
	const fewer = run('const a = "The canvas";');
	if (fewer.mismatches.length !== 1 || fewer.mismatches[0].got !== 1) fail("a removed use did not fail the stale count");
	if (run("const a = 1;").stale.length !== 1) fail("an entry for a clean file was not reported stale");
	if (run(two, []).violations.length !== 2) fail("an unrecorded file did not report each use");
	if (run(`${two}\nconst c = "Log in";`).violations.length !== 1) fail("an entry for one phrase covered another");
	if (evaluate(ts, new Map([["apps/console/app/api/x/route.ts", two]]), [], phrases).violations.length !== 0) fail("an out-of-scope file was read");
	// The parser: the empty form, both entry kinds, and every malformed shape must throw.
	const parsed = parseLedger(
		`# c\nentries:\n  - file: ${F}\n    phrase: "canvas"\n    count: 2\n    reason: "a decision"\n  - file: ${F}\n    phrase: "Log in"\n    count: 1\n    lifts: "#123"\n`,
	);
	if (
		parsed.length !== 2 ||
		parsed[0].count !== 2 ||
		parsed[0].reason !== "a decision" ||
		parsed[1].phrase !== "Log in" ||
		parsed[1].lifts !== "#123" ||
		parseLedger("entries: []\n").length !== 0
	) {
		fail("parseLedger misread a well-formed ledger");
	}
	const malformed = [
		["no entries key", "# only a comment\n"],
		["content after []", `entries: []\n  - file: ${F}\n`],
		["a missing phrase", `entries:\n  - file: ${F}\n    count: 1\n    reason: r\n`],
		["a missing count", `entries:\n  - file: ${F}\n    phrase: canvas\n    reason: r\n`],
		["neither reason nor lifts", `entries:\n  - file: ${F}\n    phrase: canvas\n    count: 1\n`],
		["both reason and lifts", `entries:\n  - file: ${F}\n    phrase: canvas\n    count: 1\n    reason: r\n    lifts: "#1"\n`],
		["a lifts that names no issue", `entries:\n  - file: ${F}\n    phrase: canvas\n    count: 1\n    lifts: later\n`],
		["a zero count", `entries:\n  - file: ${F}\n    phrase: canvas\n    count: 0\n    reason: r\n`],
		["a mis-indented field", `entries:\n  - file: ${F}\n   phrase: canvas\n    count: 1\n    reason: r\n`],
		["an unknown field", `entries:\n  - file: ${F}\n    phrase: canvas\n    count: 1\n    reason: r\n    note: x\n`],
		[
			"a duplicate (file, phrase)",
			`entries:\n  - file: ${F}\n    phrase: canvas\n    count: 1\n    reason: r\n  - file: ${F}\n    phrase: canvas\n    count: 1\n    reason: s\n`,
		],
	];
	for (const [name, text] of malformed) {
		let threw = false;
		try {
			parseLedger(text);
		} catch {
			threw = true;
		}
		if (!threw) fail(`parseLedger accepted ${name}`);
	}
	// The real inputs: the vocabulary loads and rejects words, and every ledger entry names a file
	// the guard reads and a phrase the vocabulary rejects.
	try {
		const real = bannedPhrases(await loadVocabulary(ts)).map((p) => p.phrase);
		for (const e of parseLedger(readFileSync(join(ROOT, LEDGER), "utf8"))) {
			if (!inScope(e.file)) fail(`ledger entry ${e.file} is outside the scanned scope`);
			if (!real.includes(e.phrase)) fail(`ledger entry ${e.file} names "${e.phrase}", which ${VOCABULARY_FILE} does not reject`);
		}
	} catch (err) {
		fail(`the real vocabulary or ledger does not load: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (failed) {
		console.error(`check-vocabulary --self-test: ${failed} failure(s)`);
		return 1;
	}
	console.log("✓ check-vocabulary --self-test: every case behaves");
	return 0;
}

/** The real run: the tracked console files against the vocabulary and the ledger. */
async function main() {
	let ts;
	let phrases;
	let ledger;
	try {
		ts = loadTypeScript();
		phrases = bannedPhrases(await loadVocabulary(ts));
		ledger = parseLedger(readFileSync(join(ROOT, LEDGER), "utf8"));
	} catch (err) {
		console.error(`✗ check-vocabulary: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
	const files = new Map(trackedSources(ROOT));
	return report(evaluate(ts, files, ledger, phrases), files.size, phrases.length);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(process.argv.includes("--self-test") ? await selfTest() : await main());
}
