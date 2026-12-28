#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// check-sql-date-params — refuses a JavaScript Date interpolated as a value into a drizzle-orm raw `sql`
// template.
//
// WHY. A raw `sql` template does not encode its values through a column, so a Date reaches the
// postgres driver as a bare parameter, and the driver refuses it at run time. It type-checks, it
// lints, and every unit test that mocks the database passes. Only the batch-only Integration job
// (real Postgres) sees it, so the PR's fast lane was green and the merge queue jammed twice in one
// night on the same defect: Jobs #10104 (`pending.expires_at > ${now}`) and Alerts #10191 (the
// reminder sweep and the noisy-rule check). The fix is the encoding the column would have done:
// `${d.toISOString()}::timestamptz`, a helper returning `SQL` that does the same, or a drizzle
// operator on the column (`gt(table.col, d)`), which maps the value through the column.
//
// HOW — BY TYPE, NOT BY TEXT. A pattern over `${now}` is a rendering match: it misses `${cutoff}`,
// `${row.at}`, and `${new Date()}`. This builds a TypeScript program for the project, the same one
// `tsc --noEmit` checks, and asks the type checker two questions of every tagged template:
//   1. Does the tag resolve, through any import alias, to the `sql` that drizzle-orm declares?
//      (`sql`, `sql<T>`, `import { sql as q }` and `q` all count. A tag of another name or another
//      package, such as `html`, does not.)
//   2. Is the type of an interpolated expression a Date, a union or intersection with a Date in it
//      (`Date | null`, `Date | undefined`, a branded Date), or an array or tuple of those? drizzle
//      spreads an array into one parameter per element, so a `Date[]` fails the same way.
//
// WHAT IT CANNOT SEE — the boundary, stated so nobody reads green as "no Date can reach a query":
//   · A value typed `any` or `unknown` that holds a Date at run time. The checker has no Date to
//     find. (`unknown` is how a JSON-decoded row usually arrives; narrow it before interpolating.)
//   · A Date inside an object or a JSON value passed as one parameter (`${{ at: now }}`). That is a
//     different encoding question (jsonb), and the rule does not look inside objects.
//   · `sql.raw(…)`, `sql.join(…)`, `sql.placeholder(…)` and every other non-template form: their
//     arguments are not template interpolations. `sql.raw(String(now))` is a string, not a Date.
//   · A `sql` reached through a local re-export rather than an import from drizzle-orm. None exists
//     today; the program's root files are the ones whose text names "drizzle-orm", so a file that
//     only imports a re-export would not be walked.
//   · The query builder's own methods (`.where(gt(col, now))`, `.set({ at: now })`): those encode
//     through the column and are correct, which is why they are not read.
//
// USAGE
//   node scripts/check-sql-date-params.mjs <project dir> [<project dir> …]
//       Each directory has a tsconfig.json and resolves `typescript` from its own node_modules.
//       Wired after `tsc --noEmit` in the `check-types` script of apps/console (which also checks
//       packages/support, a published package whose own scripts would need a changeset to change,
//       and which the console depends on, so turbo re-runs the console's task when it moves) and of
//       ee, so the fast lane's "TypeScript — lint · types" job runs it.
//   node scripts/check-sql-date-params.mjs --self-test
//       Builds a fixture program (a stand-in drizzle-orm declaration) and checks that every line
//       marked `// expect: flag` is flagged and no other line is: the defect from both incidents
//       must FAIL, their two shipped fixes must PASS, and each stated blind spot stays unflagged so
//       the boundary above is tested rather than asserted.
//
// Exit 0 clean · 1 findings (or a self-test mismatch) · 2 usage or setup error.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The message every finding carries: what is wrong and the two ways to fix it. */
const FIX =
	"a Date interpolated into a drizzle `sql` template reaches the postgres driver unencoded and is refused at run time — " +
	"write `${d.toISOString()}::timestamptz`, or compare through the column with a drizzle operator (gt, lt, …)";

/** Loads the TypeScript compiler the given project type-checks with. */
function loadTypeScript(projectDir) {
	const require = createRequire(path.join(projectDir, "package.json"));
	return require("typescript");
}

/** Is `sym` the `Date` interface/var that TypeScript's own lib files declare? */
function isLibDate(sym) {
	if (!sym || sym.getName() !== "Date") return false;
	return (sym.declarations ?? []).some((d) => {
		const sf = d.getSourceFile();
		return sf.hasNoDefaultLib || /[\\/]typescript[\\/]lib[\\/]lib\.[^\\/]*\.d\.ts$/.test(sf.fileName);
	});
}

/** Does `type` carry a Date: itself, in a union or intersection member, or as an array/tuple element? */
function carriesDate(ts, checker, type, depth = 0) {
	if (depth > 6) return false;
	if (type.isUnionOrIntersection()) return type.types.some((t) => carriesDate(ts, checker, t, depth + 1));
	if (isLibDate(type.getSymbol())) return true;
	const isArrayLike =
		(typeof checker.isArrayType === "function" && checker.isArrayType(type)) ||
		(typeof checker.isTupleType === "function" && checker.isTupleType(type));
	if (isArrayLike) return checker.getTypeArguments(type).some((t) => carriesDate(ts, checker, t, depth + 1));
	return false;
}

/** Does this tagged template's tag resolve, through any alias, to drizzle-orm's `sql`? */
function isDrizzleSql(ts, checker, tag) {
	const node = ts.isPropertyAccessExpression(tag) ? tag.name : tag;
	if (!ts.isIdentifier(node)) return false;
	let sym = checker.getSymbolAtLocation(node);
	if (!sym) return false;
	if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
	if (sym.getName() !== "sql") return false;
	return (sym.declarations ?? []).some((d) => /[\\/]drizzle-orm[\\/]/.test(d.getSourceFile().fileName));
}

/**
 * Every finding in one project: `{ file, line, col, text }`, file relative to the repo root. `ts` is
 * the compiler to build with; `pickRoot(text)` chooses which of the tsconfig's files to walk.
 */
function scanWith(ts, projectDir, pickRoot) {
	const configPath = path.join(projectDir, "tsconfig.json");
	const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
	if (!parsed) throw new Error(`cannot read ${configPath}`);
	const roots = parsed.fileNames.filter((f) => !/[\\/]node_modules[\\/]/.test(f) && pickRoot(readFileSync(f, "utf8")));
	const program = ts.createProgram({ rootNames: roots, options: { ...parsed.options, noEmit: true, incremental: false } });
	const checker = program.getTypeChecker();
	const findings = [];
	let templates = 0;
	for (const file of roots) {
		const sf = program.getSourceFile(file);
		if (!sf) continue;
		/** Walks the tree and records each Date interpolation in a drizzle `sql` template. */
		const visit = (n) => {
			if (ts.isTaggedTemplateExpression(n) && isDrizzleSql(ts, checker, n.tag)) {
				templates++;
				const spans = ts.isTemplateExpression(n.template) ? n.template.templateSpans : [];
				for (const span of spans) {
					if (carriesDate(ts, checker, checker.getTypeAtLocation(span.expression))) {
						const { line, character } = sf.getLineAndCharacterOfPosition(span.expression.getStart(sf));
						findings.push({ file: path.relative(ROOT, file), line: line + 1, col: character + 1, text: span.expression.getText(sf) });
					}
				}
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
	}
	return { findings, files: roots.length, templates };
}

/** Every finding in a project, built with the project's own compiler over the files naming drizzle-orm. */
function scanProject(projectDir) {
	return scanWith(loadTypeScript(projectDir), projectDir, (text) => text.includes("drizzle-orm"));
}

/** The fixture program for --self-test: a stand-in drizzle-orm and one file of marked cases. */
const FIXTURE_DRIZZLE = `
export interface SQL<T = unknown> { readonly _type: T }
export declare function sql<T = unknown>(strings: TemplateStringsArray, ...params: any[]): SQL<T>;
export declare namespace sql { function raw(s: string): SQL; }
export declare function gt(left: unknown, right: unknown): SQL;
`;

const FIXTURE_CASES = `
import { gt, sql, sql as q, type SQL } from "drizzle-orm";
declare const now: Date;
declare const cutoff: Date;
declare const maybe: Date | null;
declare const dates: Date[];
declare const pair: [string, Date];
declare const branded: Date & { readonly __brand: "utc" };
declare const row: { at: Date; name: string };
declare const u: unknown;
declare const a: any;
declare const obj: { at: Date };
declare const html: (s: TemplateStringsArray, ...v: unknown[]) => string;
declare const col: unknown;

// The two incidents, as they reached the queue.
export const jobs = sql\`pending.expires_at > \${now}\`; // expect: flag
export const alerts = sql\`last_notified_at <= \${cutoff} - interval '1 hour'\`; // expect: flag
// The same defect under other names and shapes.
export const typed = sql<number>\`count(*) filter (where at > \${now})\`; // expect: flag
export const aliased = q\`at > \${now}\`; // expect: flag
export const nullable = sql\`at > \${maybe}\`; // expect: flag
export const list = sql\`at = any(\${dates})\`; // expect: flag
export const tuple = sql\`x in \${pair}\`; // expect: flag
export const brand = sql\`at > \${branded}\`; // expect: flag
export const member = sql\`at > \${row.at}\`; // expect: flag
export const fresh = sql\`at > \${new Date()}\`; // expect: flag

// The two shipped fixes (Jobs #10104, Alerts #10191) must pass.
export const jobsFixed = sql\`pending.expires_at > \${now.toISOString()}::timestamptz\`;
const ts = (d: Date): SQL => sql\`\${d.toISOString()}::timestamptz\`;
export const alertsFixed = sql\`last_notified_at <= \${ts(cutoff)} - interval '1 hour'\`;
// Correct encodings and non-Date values pass.
export const viaColumn = gt(col, now);
export const name = sql\`name = \${row.name}\`;
export const otherTag = html\`<time>\${now}</time>\`;
export const raw = sql.raw(String(now));
// The stated blind spots stay unflagged, so the boundary is tested rather than asserted.
export const blindUnknown = sql\`at > \${u}\`;
export const blindAny = sql\`at > \${a}\`;
export const blindObject = sql\`payload = \${obj}\`;
`;

/** Runs the rule over the fixture and compares flagged lines with the `// expect: flag` markers. */
function selfTest() {
	const dir = mkdtempSync(path.join(tmpdir(), "sql-date-selftest-"));
	try {
		mkdirSync(path.join(dir, "node_modules", "drizzle-orm"), { recursive: true });
		writeFileSync(path.join(dir, "node_modules", "drizzle-orm", "package.json"), JSON.stringify({ name: "drizzle-orm", types: "index.d.ts" }));
		writeFileSync(path.join(dir, "node_modules", "drizzle-orm", "index.d.ts"), FIXTURE_DRIZZLE);
		writeFileSync(path.join(dir, "cases.ts"), FIXTURE_CASES);
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "sql-date-selftest", private: true }),
		);
		writeFileSync(
			path.join(dir, "tsconfig.json"),
			JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "esnext", moduleResolution: "bundler", noEmit: true, skipLibCheck: true }, include: ["cases.ts"] }),
		);
		// TypeScript comes from apps/console; the fixture project has no node_modules of its own for it.
		const ts = loadTypeScript(path.join(ROOT, "apps", "console"));
		const expected = new Set(
			FIXTURE_CASES.split("\n")
				.map((l, i) => (l.includes("// expect: flag") ? i + 1 : 0))
				.filter(Boolean),
		);
		const { findings } = scanWith(ts, dir, () => true);
		const got = new Set(findings.map((f) => f.line));
		const lines = FIXTURE_CASES.split("\n");
		let failed = 0;
		for (const l of expected) {
			if (!got.has(l)) {
				console.error(`  FAIL  not flagged (should be): line ${l}: ${lines[l - 1].trim()}`);
				failed++;
			} else console.log(`  ok    flagged: ${lines[l - 1].trim()}`);
		}
		for (const l of got) {
			if (!expected.has(l)) {
				console.error(`  FAIL  flagged (should not be): line ${l}: ${lines[l - 1].trim()}`);
				failed++;
			}
		}
		const passing = lines.length - expected.size;
		if (failed) {
			console.error(`self-test: ${failed} mismatch(es)`);
			return 1;
		}
		console.log(`self-test: all passed — ${expected.size} defect line(s) flagged, nothing else in ${passing} other line(s)`);
		return 0;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Entry point. */
function main(argv) {
	if (argv.includes("--self-test")) return selfTest();
	const dirs = argv.filter((a) => !a.startsWith("--"));
	if (dirs.length === 0) {
		console.error("usage: check-sql-date-params.mjs <project dir> [...] | --self-test");
		return 2;
	}
	let total = 0;
	for (const d of dirs) {
		const dir = path.resolve(d);
		let result;
		try {
			result = scanProject(dir);
		} catch (err) {
			console.error(`check-sql-date-params: ${dir}: ${err instanceof Error ? err.message : String(err)}`);
			return 2;
		}
		const where = path.relative(ROOT, dir) || ".";
		// A project whose files name drizzle-orm but in which not one `sql` template resolved to it
		// did not measure anything: drizzle-orm's types did not load (no install, a broken path), and
		// "no finding" would be read as "clean". Refuse it rather than pass vacuously.
		if (result.files > 0 && result.templates === 0) {
			console.error(`check-sql-date-params: ${where}: ${result.files} file(s) name drizzle-orm but no \`sql\` template resolved to it — are its node_modules installed?`);
			return 2;
		}
		for (const f of result.findings) console.error(`✗ ${f.file}:${f.line}:${f.col}  \${${f.text}} — ${FIX}`);
		total += result.findings.length;
		if (result.findings.length === 0) {
			console.log(`✓ check-sql-date-params: ${where} — ${result.templates} drizzle sql template(s) in ${result.files} file(s), no Date interpolated`);
		}
	}
	return total ? 1 : 0;
}

process.exit(main(process.argv.slice(2)));
