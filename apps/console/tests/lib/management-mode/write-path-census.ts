// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE WRITE-PATH CENSUS: which code can write a project's component tables, and whether every way of
// reaching that code passes through the management-mode gate (lib/management-mode/gate.ts).
//
// It reads the source with the TypeScript compiler — structure, not formatting — in four steps:
//
//   1. The component tables are every `pgTable` declared in lib/db/schema/project-components.ts, less
//      the two that are not components (the staged rows and the audit log, named by the caller).
//   2. A WRITE SITE is a call `<x>.insert(T)`, `<x>.update(T)` or `<x>.delete(T)` whose `T` resolves,
//      through the file's imports and re-exports, to one of those tables — or is `<registry>.table`,
//      the component-kind registry's handle on a table (lib/cli/project-components.ts).
//   3. A UNIT is a top-level declaration (a function, a const, a class). Units reference each other
//      when one names the other, resolved through imports, so `import { a as b }` and a barrel's
//      `export * from` are followed. Names inside type positions are not references.
//   4. A unit is GATED when it calls `assertComponentWritable` or `guardComponentWrite`, resolved the
//      same way. Starting from every unit nobody references (a route handler, a page, a script's
//      entry) that is neither gated nor exempt, the walk follows references down and stops at a gated
//      or exempt unit. A write site the walk reaches is a write path that bypasses the gate.
//
// WHAT IT CANNOT SEE, stated so nobody reads it as more: a table held in a local variable
// (`const t = projectNetwork; tx.insert(t)`), a function reached through a dynamic `import()` or a
// computed property, raw SQL, a component table declared outside project-components.ts, and the ORDER
// inside a gated unit (a gate that runs after its write, or on one branch only, counts as a gate).
// Names that shadow an imported one are read as the import, which can only add a reference — so the
// census can report a path that is not there, never miss one that is.

import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";

/** A source file, by its path relative to apps/console with `/` separators. */
export interface CensusSource {
	path: string;
	text: string;
}

/** A call that writes a component table. */
export interface WriteSite {
	/** `file#unit` of the declaration the call is in. */
	unit: string;
	line: number;
	method: "insert" | "update" | "delete";
	/** The table's export name, or `<registry>.table` for the kind registry. */
	table: string;
}

/** A write site reached from an entry point without passing a gate, with the path that reaches it. */
export interface UncoveredWrite {
	site: WriteSite;
	/** From the entry unit down to the writing unit, each `file#unit`. */
	chain: string[];
}

/** What the census found. */
export interface CensusResult {
	sites: WriteSite[];
	gated: Set<string>;
	uncovered: UncoveredWrite[];
	/** Units from which some write site is reachable (each write unit included). */
	reachesWrite: Set<string>;
	units: Set<string>;
}

/** What the census needs to know beyond the source. */
export interface CensusOptions {
	/** The file whose `pgTable`s are the component tables. */
	tablesFile: string;
	/** Tables in that file that are not components. */
	notComponents: readonly string[];
	/** `file#name` of each gate function. */
	gates: readonly string[];
	/** `file#unit` keys that are write paths by design but not design edits (each with a reason). */
	exempt: ReadonlySet<string>;
}

/** The methods that write a table. */
const WRITE_METHODS = new Set(["insert", "update", "delete"]);

/** A file's parse, with what the walk needs. */
interface ParsedFile {
	path: string;
	sf: ts.SourceFile;
	/** Local name → `file#name` it resolves to (imports and the file's own top-level units). */
	locals: Map<string, string>;
	/** Namespace import local name → resolved file. */
	namespaces: Map<string, string>;
	/** Re-exports: exported name → `file#name`; and `export * from` targets. */
	reexports: Map<string, string>;
	starExports: string[];
	units: Map<string, ts.Node>;
}

/** Resolves a module specifier from `from` to a path in `known`, or null for a package. */
function resolveModule(spec: string, from: string, known: ReadonlySet<string>): string | null {
	let base: string;
	if (spec.startsWith("@/")) base = spec.slice(2);
	else if (spec.startsWith(".")) base = relative(".", join(dirname(from), spec)).split(sep).join("/");
	else return null;
	for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
		if (known.has(candidate)) return candidate;
	}
	return null;
}

/** The top-level declarations of a file, by name. A statement that declares nothing is `<module>`. */
function topLevelUnits(sf: ts.SourceFile): Map<string, ts.Node> {
	const units = new Map<string, ts.Node>();
	for (const st of sf.statements) {
		if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
			units.set(st.name.text, st);
		} else if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isExportAssignment(st)) {
			units.set("default", st);
		} else if (ts.isVariableStatement(st)) {
			for (const decl of st.declarationList.declarations) {
				if (ts.isIdentifier(decl.name)) units.set(decl.name.text, decl);
				else units.set("<module>", st);
			}
		} else if (
			!ts.isImportDeclaration(st) &&
			!ts.isInterfaceDeclaration(st) &&
			!ts.isTypeAliasDeclaration(st) &&
			!ts.isExportDeclaration(st)
		) {
			units.set("<module>", st);
		}
	}
	return units;
}

/** Parses one file: its units, its imports, its re-exports. */
function parseFile(src: CensusSource, known: ReadonlySet<string>): ParsedFile {
	const sf = ts.createSourceFile(
		src.path,
		src.text,
		ts.ScriptTarget.Latest,
		true,
		src.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const units = topLevelUnits(sf);
	const locals = new Map<string, string>();
	const namespaces = new Map<string, string>();
	const reexports = new Map<string, string>();
	const starExports: string[] = [];
	for (const name of units.keys()) locals.set(name, `${src.path}#${name}`);
	for (const st of sf.statements) {
		if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
			const target = resolveModule(st.moduleSpecifier.text, src.path, known);
			const clause = st.importClause;
			if (!target || !clause || clause.isTypeOnly) continue;
			if (clause.name) locals.set(clause.name.text, `${target}#default`);
			const bindings = clause.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, target);
			if (bindings && ts.isNamedImports(bindings)) {
				for (const el of bindings.elements) {
					if (el.isTypeOnly) continue;
					locals.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`);
				}
			}
		}
		if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
			const target = resolveModule(st.moduleSpecifier.text, src.path, known);
			if (!target || st.isTypeOnly) continue;
			if (!st.exportClause) starExports.push(target);
			else if (ts.isNamedExports(st.exportClause)) {
				for (const el of st.exportClause.elements) {
					reexports.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`);
				}
			}
		}
	}
	return { path: src.path, sf, locals, namespaces, reexports, starExports, units };
}

/** Whether an identifier is a NAME being declared or a property key, rather than a reference. */
function isDeclarationName(node: ts.Identifier): boolean {
	const p = node.parent;
	if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
	if (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) return true;
	if (
		(ts.isPropertyAssignment(p) ||
			ts.isPropertyDeclaration(p) ||
			ts.isMethodDeclaration(p) ||
			ts.isGetAccessorDeclaration(p) ||
			ts.isSetAccessorDeclaration(p) ||
			ts.isFunctionDeclaration(p) ||
			ts.isFunctionExpression(p) ||
			ts.isClassDeclaration(p) ||
			ts.isClassExpression(p) ||
			ts.isVariableDeclaration(p) ||
			ts.isParameter(p) ||
			ts.isEnumMember(p) ||
			ts.isJsxAttribute(p)) &&
		p.name === node
	) {
		return true;
	}
	if ((ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) && p.label === node) return true;
	return (
		ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)
	);
}

/** Runs the census over `sources`. */
export function runCensus(sources: readonly CensusSource[], opts: CensusOptions): CensusResult {
	const known = new Set(sources.map((s) => s.path));
	const files = new Map<string, ParsedFile>();
	for (const src of sources) files.set(src.path, parseFile(src, known));

	/** Follows re-exports until `key` names a declaration (or nothing more is known). */
	const canonical = (key: string, seen = new Set<string>()): string => {
		if (seen.has(key)) return key;
		seen.add(key);
		const hash = key.lastIndexOf("#");
		const file = files.get(key.slice(0, hash));
		const name = key.slice(hash + 1);
		if (!file || file.units.has(name)) return key;
		const named = file.reexports.get(name);
		if (named) return canonical(named, seen);
		for (const star of file.starExports) {
			const found = canonical(`${star}#${name}`, seen);
			const f = files.get(found.slice(0, found.lastIndexOf("#")));
			if (f?.units.has(found.slice(found.lastIndexOf("#") + 1))) return found;
		}
		return key;
	};

	const tablesFile = files.get(opts.tablesFile);
	if (!tablesFile) throw new Error(`census: ${opts.tablesFile} is not among the sources`);
	const tables = new Set<string>();
	for (const [name, node] of tablesFile.units) {
		if (
			ts.isVariableDeclaration(node) &&
			node.initializer &&
			ts.isCallExpression(node.initializer) &&
			ts.isIdentifier(node.initializer.expression) &&
			node.initializer.expression.text === "pgTable" &&
			!opts.notComponents.includes(name)
		) {
			tables.add(`${opts.tablesFile}#${name}`);
		}
	}
	for (const name of opts.notComponents) {
		if (!tablesFile.units.has(name)) throw new Error(`census: ${name} is not declared in ${opts.tablesFile}`);
	}
	const gates = new Set(opts.gates);

	const sites: WriteSite[] = [];
	const gated = new Set<string>();
	const refs = new Map<string, Set<string>>();
	const referenced = new Set<string>();
	const units = new Set<string>();

	for (const file of files.values()) {
		/** Resolves an expression to the `file#name` it names, or null. */
		const resolveExpr = (expr: ts.Expression): string | null => {
			if (ts.isIdentifier(expr)) {
				const local = file.locals.get(expr.text);
				return local ? canonical(local) : null;
			}
			if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
				const ns = file.namespaces.get(expr.expression.text);
				if (ns) return canonical(`${ns}#${expr.name.text}`);
			}
			return null;
		};
		for (const [unitName, root] of file.units) {
			const unit = `${file.path}#${unitName}`;
			units.add(unit);
			const out = new Set<string>();
			const visit = (node: ts.Node): void => {
				if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
				if (ts.isCallExpression(node)) {
					const callee = node.expression;
					const target = resolveExpr(callee);
					if (target && gates.has(target)) gated.add(unit);
					if (ts.isPropertyAccessExpression(callee) && WRITE_METHODS.has(callee.name.text)) {
						const arg = node.arguments[0];
						const resolved = arg ? resolveExpr(arg) : null;
						const isRegistry = arg && ts.isPropertyAccessExpression(arg) && arg.name.text === "table";
						if ((resolved && tables.has(resolved)) || isRegistry) {
							const method = callee.name.text;
							if (method === "insert" || method === "update" || method === "delete") {
								sites.push({
									unit,
									line: file.sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
									method,
									table: resolved && tables.has(resolved) ? resolved.slice(resolved.indexOf("#") + 1) : "<registry>.table",
								});
							}
						}
					}
				}
				if (ts.isIdentifier(node) && !isDeclarationName(node)) {
					const local = file.locals.get(node.text);
					if (local) out.add(canonical(local));
				}
				if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
					const ns = file.namespaces.get(node.expression.text);
					if (ns) out.add(canonical(`${ns}#${node.name.text}`));
				}
				ts.forEachChild(node, visit);
			};
			visit(root);
			out.delete(unit);
			refs.set(unit, out);
			for (const target of out) referenced.add(target);
		}
	}

	// Who references whom, reversed: for each unit, the units it is referenced BY.
	const referencedBy = new Map<string, Set<string>>();
	for (const [from, targets] of refs) {
		for (const to of targets) {
			const set = referencedBy.get(to) ?? new Set<string>();
			set.add(from);
			referencedBy.set(to, set);
		}
	}

	// Units from which a write is reachable: walk UP from each writing unit.
	const reachesWrite = new Set<string>();
	const up = sites.map((s) => s.unit);
	while (up.length) {
		const u = up.pop();
		if (u === undefined || reachesWrite.has(u)) continue;
		reachesWrite.add(u);
		for (const caller of referencedBy.get(u) ?? []) up.push(caller);
	}

	// Walk DOWN from every entry (a unit nobody references) that is neither gated nor exempt,
	// stopping at a gated or exempt unit. Only units that reach a write matter.
	const stops = (u: string) => gated.has(u) || opts.exempt.has(u);
	const parent = new Map<string, string | null>();
	const queue: string[] = [];
	for (const u of reachesWrite) {
		if (!referenced.has(u) && !stops(u)) {
			parent.set(u, null);
			queue.push(u);
		}
	}
	while (queue.length) {
		const u = queue.shift();
		if (u === undefined) break;
		for (const next of refs.get(u) ?? []) {
			if (parent.has(next) || stops(next) || !reachesWrite.has(next)) continue;
			parent.set(next, u);
			queue.push(next);
		}
	}

	const uncovered: UncoveredWrite[] = [];
	for (const site of sites) {
		if (!parent.has(site.unit)) continue;
		const chain: string[] = [];
		for (let u: string | null | undefined = site.unit; u; u = parent.get(u)) chain.unshift(u);
		uncovered.push({ site, chain });
	}
	return { sites, gated, uncovered, reachesWrite, units };
}
