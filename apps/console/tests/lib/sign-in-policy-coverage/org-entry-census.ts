// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ORG-ENTRY CENSUS: which modules resolve an organization scope for a person, and which of them
// ask the sign-in policy gate (lib/auth/step-up.ts).
//
// It reads the source with the TypeScript compiler — structure, not text:
//
//   1. A RESOLVER is a module that REFERENCES one of the scope resolvers — `getActiveScope`
//      (lib/auth/scope.ts) or `resolveTurnActor` (lib/authz/guard.ts) — as a value: a call, or the
//      function handed on (`resolveScope: getActiveScope`). The name is resolved through the file's
//      imports, so `import { getActiveScope as scope }`, a namespace import (`s.getActiveScope`) and a
//      re-export (`export { getActiveScope } from …`) all count; a type position, a comment and a
//      string do not. A dynamic `import()` of either resolver's module counts as a reference.
//   2. A module ASKS THE GATE when it references, the same way, one of the gate's entry points
//      (`GATE_ENTRY_POINTS`). lib/auth/step-up.ts declares them, so there a reference to its own
//      top-level declaration of one counts.
//   3. Every module imported by (or importing) a module is its NEIGHBOUR: the direct import edges,
//      both directions, resolved like the names.
//
// WHAT IT CANNOT SEE, stated so nobody reads it as more. It is PER MODULE: a module that asks the gate
// on one path and resolves a scope on another counts as asking, and the ORDER inside a function (a
// gate asked after the data is read) is not read. A resolver reached through another resolver is the
// inner one's module (`currentActor` is lib/authz/guard.ts), so a wrapper that hands out a scope
// without being one of the two names above is not enumerated: `authorizeUserId`, `authorizeCli` and
// `currentActor` themselves live in lib/authz/guard.ts and are read there. Files outside the
// boundary (`ROOTS`: tests, e2e helpers and scripts are not request paths) are not read, nor is the
// ee/ package's own scope resolver.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";

/** The directories of apps/console whose modules serve requests: the census boundary. */
export const ROOTS = ["app", "lib", "components", "hooks"] as const;

/** `file#export` of each scope resolver. */
export const SCOPE_RESOLVERS = ["lib/auth/scope.ts#getActiveScope", "lib/authz/guard.ts#resolveTurnActor"] as const;

/** The module that defines the gate. */
export const GATE_MODULE = "lib/auth/step-up.ts";

/** The gate's entry points: asking any of them is asking the gate. */
export const GATE_ENTRY_POINTS = [
	"signInPolicyDecision",
	"enforceOrgEntry",
	"requestSignInPolicyDecision",
	"cliSignInPolicy",
	"cliOrgSignInPolicyRefusal",
] as const;

/** A source module, by its path relative to apps/console with `/` separators. */
export interface CensusSource {
	path: string;
	text: string;
}

/** What the census found for one module. */
export interface ModuleFacts {
	/** The resolvers it references (`file#export`). */
	resolves: string[];
	/** The gate entry points it references. */
	asks: string[];
	/** Modules it imports (resolved to paths in the source set). */
	imports: string[];
}

/** The census: facts per module, and who imports whom. */
export interface Census {
	modules: Map<string, ModuleFacts>;
	/** True when `a` imports `b` or `b` imports `a`. */
	neighbours(a: string, b: string): boolean;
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

/** True when `node` sits in a type position (inside a type annotation, an interface or a type alias). */
function inTypePosition(node: ts.Node): boolean {
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return true;
	}
	return false;
}

/** The census of `sources`: for each module, the resolvers it references, the gate entry points it asks, and its imports. */
export function takeCensus(sources: readonly CensusSource[]): Census {
	const known = new Set(sources.map((s) => s.path));
	const resolverSet = new Set<string>(SCOPE_RESOLVERS);
	const resolverModules = new Set(SCOPE_RESOLVERS.map((r) => r.split("#")[0]));
	const gateSet = new Set<string>(GATE_ENTRY_POINTS.map((name) => `${GATE_MODULE}#${name}`));
	const modules = new Map<string, ModuleFacts>();
	const edges = new Set<string>();

	for (const source of sources) {
		const kind = source.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
		const sf = ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, true, kind);
		/** Local value name → `file#export` it is bound to. */
		const locals = new Map<string, string>();
		/** Namespace import local name → module path. */
		const namespaces = new Map<string, string>();
		const facts: ModuleFacts = { resolves: [], asks: [], imports: [] };
		const note = (key: string) => {
			if (resolverSet.has(key) && !facts.resolves.includes(key)) facts.resolves.push(key);
			if (gateSet.has(key) && !facts.asks.includes(key.split("#")[1])) facts.asks.push(key.split("#")[1]);
		};
		const importEdge = (target: string) => {
			if (!facts.imports.includes(target)) facts.imports.push(target);
			edges.add(`${source.path}->${target}`);
		};

		// The module's own top-level declarations bind to itself (the gate module's entry points).
		for (const st of sf.statements) {
			if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
				locals.set(st.name.text, `${source.path}#${st.name.text}`);
			}
		}

		for (const st of sf.statements) {
			if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
				const target = resolveModule(st.moduleSpecifier.text, source.path, known);
				if (!target) continue;
				importEdge(target);
				const clause = st.importClause;
				if (!clause || clause.isTypeOnly) continue;
				const bindings = clause.namedBindings;
				if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, target);
				if (bindings && ts.isNamedImports(bindings)) {
					for (const el of bindings.elements) {
						if (el.isTypeOnly) continue;
						locals.set(el.name.text, `${target}#${(el.propertyName ?? el.name).text}`);
					}
				}
			} else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
				const target = resolveModule(st.moduleSpecifier.text, source.path, known);
				if (!target) continue;
				importEdge(target);
				if (st.isTypeOnly) continue;
				if (!st.exportClause) {
					// `export * from` a resolver's module hands every resolver on.
					for (const r of SCOPE_RESOLVERS) if (r.startsWith(`${target}#`)) note(r);
				} else if (ts.isNamedExports(st.exportClause)) {
					for (const el of st.exportClause.elements) {
						if (!el.isTypeOnly) note(`${target}#${(el.propertyName ?? el.name).text}`);
					}
				}
			}
		}

		const visit = (node: ts.Node): void => {
			if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
			if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
				const [arg] = node.arguments;
				if (arg && ts.isStringLiteralLike(arg)) {
					const target = resolveModule(arg.text, source.path, known);
					if (target) {
						importEdge(target);
						if (resolverModules.has(target)) for (const r of SCOPE_RESOLVERS) if (r.startsWith(`${target}#`)) note(r);
						if (target === GATE_MODULE) facts.asks.push("<dynamic import>");
					}
				}
			}
			if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
				const ns = namespaces.get(node.expression.text);
				if (ns && !inTypePosition(node)) note(`${ns}#${node.name.text}`);
			}
			if (ts.isIdentifier(node) && !inTypePosition(node)) {
				const parent = node.parent;
				const isDeclarationName =
					(ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isVariableDeclaration(parent) ||
						ts.isParameter(parent)) &&
					parent.name === node;
				const isPropertyName =
					(ts.isPropertyAccessExpression(parent) && parent.name === node) ||
					(ts.isPropertyAssignment(parent) && parent.name === node) ||
					ts.isPropertySignature(parent) ||
					(ts.isMethodDeclaration(parent) && parent.name === node);
				const bound = locals.get(node.text);
				if (bound && !isDeclarationName && !isPropertyName) note(bound);
			}
			ts.forEachChild(node, visit);
		};
		ts.forEachChild(sf, visit);
		modules.set(source.path, facts);
	}

	return {
		modules,
		neighbours: (a, b) => edges.has(`${a}->${b}`) || edges.has(`${b}->${a}`),
	};
}

/** Every `.ts`/`.tsx` module under the census `ROOTS` of the console at `consoleDir`. */
export function readConsoleSources(consoleDir: string): CensusSource[] {
	const out: CensusSource[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(join(consoleDir, dir), { withFileTypes: true })) {
			const rel = `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
				walk(rel);
			} else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
				out.push({ path: rel, text: readFileSync(join(consoleDir, rel), "utf8") });
			}
		}
	};
	for (const root of ROOTS) walk(root);
	return out;
}
