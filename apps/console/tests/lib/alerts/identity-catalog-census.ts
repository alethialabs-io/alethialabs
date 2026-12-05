// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE IDENTITY EMIT CENSUS: every alert event key and every activity-log action the identity features
// write, read from their source with the TypeScript compiler — structure, not text (EDN-S4e, #8740).
//
//   1. An ALERT EMIT is a call whose callee is named one of `ALERT_EMITTERS` — bare (`emitAlertEventSafe(…)`)
//      or as a property (`deps.emitAlertEvent(…)`). Its second argument is the event key.
//   2. An ACTIVITY WRITE is a call to one of `ACTIVITY_RECORDERS`, named the same way. `recordActivity`
//      takes the action second and the resource third (`{ type, id }`); `recordStreamEvent`
//      (ee/src/audit-stream/store.ts) takes an object whose `action` is the action and writes the
//      resource type its own SQL names, recorded here as `fixedResourceType`.
//   3. An argument is RESOLVED to the strings it can be: a string literal; a `const` bound to one, in the
//      file or imported from another module (relative or `@/`, read from disk); both arms of a `?:`;
//      a property of a `const` object literal (`ACTIONS.on`), or every property of one indexed by a
//      variable (`ACTIONS[which]`); `as const`, `satisfies` and parentheses are looked through.
//   4. An argument that is a PARAMETER of the function around the call is a FORWARDER, not a writer
//      (ee/src/group-mapping/index.ts hands core's `recordActivity` on): its callers are the writers,
//      and they are read where they are. Forwarders are listed so the test can pin them.
//   5. Anything else — a computed key, a template with a substitution, a value from a call — is
//      UNRESOLVED, and the test fails on it: an emit the census cannot name is an emit it cannot check.
//   6. A RAW WRITE — SQL text inserting into `authz_activity_log`, or a drizzle `.insert(authzActivityLog)`
//      — outside the body of a recorder named in `ACTIVITY_RECORDERS` is reported, so a new writer
//      that goes around the recorders is a failure rather than an omission.
//
// WHAT IT CANNOT SEE, stated so nobody reads it as more. Only the modules under `BOUNDARY` are read
// (their imports are read only to resolve a constant). An emit reached through a helper in another
// module — core's member-lifecycle writes that SCIM's provisioning triggers (lib/authz/member-lifecycle.ts,
// `system.member.*`) — is that module's, outside this boundary and catalogued already. A recorder
// passed under a name that is not in the two lists (`const log = deps.recordActivity; log(…)`) is not
// seen; nor is an emitter called through `.call`/`.apply`. A `const` is found by its name in the module,
// not by lexical scope, so two same-named consts in one module read as the first. The access-change approval store
// (lib/approvals/access-change/**) is inside the boundary and records no activity or alert of its own:
// an approved change runs the setting's console action, whose writes are read there.

import { dirname, join, normalize } from "node:path";
import ts from "typescript";

/** Directories (repo-relative) whose non-test modules are the census. */
export const BOUNDARY_DIRS = [
	"ee/src/enforced-sso",
	"ee/src/group-mapping",
	"ee/src/scim",
	"ee/src/audit-stream",
	"ee/src/session-policy",
	"ee/src/sign-in-policy",
	"apps/console/lib/audit-stream",
	"apps/console/lib/approvals/access-change",
] as const;

/** Single modules (repo-relative) in the census: the console actions that write identity settings. */
export const BOUNDARY_FILES = [
	"apps/console/app/server/actions/sso-enforcement.ts",
	"apps/console/app/server/actions/sso-group-mapping.ts",
	"apps/console/app/server/actions/scim.ts",
	"apps/console/app/server/actions/audit-stream.ts",
	"apps/console/app/server/actions/sign-in-policy.ts",
	"apps/console/app/server/actions/second-factor.ts",
] as const;

/** Callees that raise an alert event; the key is the second argument. */
export const ALERT_EMITTERS = ["emitAlertEvent", "emitAlertEventSafe"] as const;

/** How a recorder's call names its action and resource type. */
interface RecorderShape {
	/** `positional`: action is argument 1, resource `{ type }` argument 2. `object`: argument 1's `action`. */
	kind: "positional" | "object";
	/** The resource type a recorder writes itself, when no argument names it. */
	fixedResourceType?: string;
}

/** Callees that write an activity-log row. */
export const ACTIVITY_RECORDERS: Record<string, RecorderShape> = {
	recordActivity: { kind: "positional" },
	recordStreamEvent: { kind: "object", fixedResourceType: "audit_stream_destination" },
};

/** Where a finding is, as `path:line`. */
type Site = string;

/** One activity-log write: an action on a resource type. */
export interface ActivityWrite {
	action: string;
	resourceType: string;
	site: Site;
}

/** What the census found. */
export interface IdentityEmitCensus {
	/** The modules read as the census (repo-relative). */
	modules: string[];
	/** Each alert key raised, with where. */
	alerts: { key: string; site: Site }[];
	/** Each activity write. */
	activity: ActivityWrite[];
	/** Calls whose argument is the surrounding function's parameter. */
	forwarders: Site[];
	/** Arguments the census could not name. */
	unresolved: { site: Site; text: string }[];
	/** Activity-log writes that go around the recorders. */
	rawWrites: Site[];
}

/** Reads a repo-relative path's text, or null when there is no such file. */
export type SourceLoader = (path: string) => string | null;

/** A resolved argument: the strings it can be, a forwarded parameter, or nothing nameable. */
type Resolved = { kind: "values"; values: string[] } | { kind: "forward" } | { kind: "unresolved" };

const UNRESOLVED: Resolved = { kind: "unresolved" };

/** Parsed modules, by repo-relative path. */
class Modules {
	private readonly cache = new Map<string, ts.SourceFile | null>();
	constructor(private readonly load: SourceLoader) {}

	/** The parsed module at `path`, or null. */
	get(path: string): ts.SourceFile | null {
		if (!this.cache.has(path)) {
			const text = this.load(path);
			const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
			this.cache.set(path, text === null ? null : ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind));
		}
		return this.cache.get(path) ?? null;
	}

	/** Resolves an import specifier from module `from` to a repo-relative path, or null for a package. */
	resolve(spec: string, from: string): string | null {
		let base: string;
		if (spec.startsWith("@/")) base = `apps/console/${spec.slice(2)}`;
		else if (spec.startsWith(".")) base = normalize(join(dirname(from), spec)).split("\\").join("/");
		else return null;
		base = base.replace(/\.js$/, "");
		for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
			if (/\.tsx?$/.test(candidate) && this.get(candidate)) return candidate;
		}
		return null;
	}
}

/** Strips `as`, `satisfies`, `!` and parentheses. */
function unwrap(e: ts.Expression): ts.Expression {
	let cur = e;
	while (
		ts.isAsExpression(cur) ||
		ts.isSatisfiesExpression(cur) ||
		ts.isParenthesizedExpression(cur) ||
		ts.isNonNullExpression(cur)
	) {
		cur = cur.expression;
	}
	return cur;
}

/** The initializer of the `const` named `name` declared anywhere in `sf`, or null. */
function constInit(sf: ts.SourceFile, name: string): ts.Expression | null {
	let found: ts.Expression | null = null;
	const visit = (n: ts.Node): void => {
		if (found) return;
		if (
			ts.isVariableDeclaration(n) &&
			ts.isIdentifier(n.name) &&
			n.name.text === name &&
			n.initializer &&
			ts.isVariableDeclarationList(n.parent) &&
			(n.parent.flags & ts.NodeFlags.Const) !== 0
		) {
			found = n.initializer;
			return;
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
	return found;
}

/** The module and exported name an imported local `name` of `sf` is bound to, or null. */
function importBinding(sf: ts.SourceFile, name: string): { spec: string; exported: string } | null {
	for (const st of sf.statements) {
		if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
		const bindings = st.importClause?.namedBindings;
		if (!bindings || !ts.isNamedImports(bindings)) continue;
		for (const el of bindings.elements) {
			if (el.name.text === name) return { spec: st.moduleSpecifier.text, exported: (el.propertyName ?? el.name).text };
		}
	}
	return null;
}

/** True when `id` names a parameter of a function enclosing it. */
function isEnclosingParameter(id: ts.Identifier): boolean {
	for (let n: ts.Node | undefined = id.parent; n; n = n.parent) {
		if (ts.isFunctionLike(n)) {
			for (const p of n.parameters) {
				if (ts.isIdentifier(p.name) && p.name.text === id.text) return true;
			}
		}
	}
	return false;
}

/** The expression an identifier `name` in `sf` is bound to — a const in the file or an import — with its module. */
function bindingOf(modules: Modules, sf: ts.SourceFile, name: string): { sf: ts.SourceFile; init: ts.Expression } | null {
	const local = constInit(sf, name);
	if (local) return { sf, init: local };
	const imported = importBinding(sf, name);
	if (!imported) return null;
	const target = modules.resolve(imported.spec, sf.fileName);
	const targetSf = target ? modules.get(target) : null;
	if (!targetSf) return null;
	return bindingOf(modules, targetSf, imported.exported);
}

/** The object literal an expression is, directly or through a const binding, or null. */
function objectLiteralOf(modules: Modules, sf: ts.SourceFile, e: ts.Expression): { sf: ts.SourceFile; obj: ts.ObjectLiteralExpression } | null {
	const x = unwrap(e);
	if (ts.isObjectLiteralExpression(x)) return { sf, obj: x };
	if (ts.isIdentifier(x)) {
		const b = bindingOf(modules, sf, x.text);
		return b ? objectLiteralOf(modules, b.sf, b.init) : null;
	}
	return null;
}

/** The value expression of property `name` of an object literal (shorthand included), or null. */
function propertyOf(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | null {
	for (const p of obj.properties) {
		if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) {
			return p.initializer;
		}
		if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name;
	}
	return null;
}

/** Merges resolutions: any unresolved part makes the whole unresolved; any forward makes it a forward. */
function merge(parts: Resolved[]): Resolved {
	if (parts.some((p) => p.kind === "unresolved")) return UNRESOLVED;
	if (parts.some((p) => p.kind === "forward")) return { kind: "forward" };
	return { kind: "values", values: parts.flatMap((p) => (p.kind === "values" ? p.values : [])) };
}

/** Resolves `e` (in module `sf`) to the strings it can be. */
function resolveStrings(modules: Modules, sf: ts.SourceFile, e: ts.Expression, depth = 0): Resolved {
	if (depth > 8) return UNRESOLVED;
	const x = unwrap(e);
	if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return { kind: "values", values: [x.text] };
	if (ts.isConditionalExpression(x)) {
		return merge([resolveStrings(modules, sf, x.whenTrue, depth + 1), resolveStrings(modules, sf, x.whenFalse, depth + 1)]);
	}
	if (ts.isIdentifier(x)) {
		// A shorthand `{ type }` names the identifier in scope; its binding is read the same way.
		// A parameter shadows any module-level const of the same name.
		if (isEnclosingParameter(x)) return { kind: "forward" };
		const b = bindingOf(modules, sf, x.text);
		return b ? resolveStrings(modules, b.sf, b.init, depth + 1) : UNRESOLVED;
	}
	if (ts.isPropertyAccessExpression(x)) {
		const o = objectLiteralOf(modules, sf, x.expression);
		const v = o ? propertyOf(o.obj, x.name.text) : null;
		return o && v ? resolveStrings(modules, o.sf, v, depth + 1) : UNRESOLVED;
	}
	if (ts.isElementAccessExpression(x)) {
		const o = objectLiteralOf(modules, sf, x.expression);
		if (!o) return UNRESOLVED;
		const arg = unwrap(x.argumentExpression);
		if (ts.isStringLiteral(arg)) {
			const v = propertyOf(o.obj, arg.text);
			return v ? resolveStrings(modules, o.sf, v, depth + 1) : UNRESOLVED;
		}
		// Indexed by a variable: it can be any of the object's values.
		const parts: Resolved[] = [];
		for (const p of o.obj.properties) {
			if (!ts.isPropertyAssignment(p)) return UNRESOLVED;
			parts.push(resolveStrings(modules, o.sf, p.initializer, depth + 1));
		}
		return merge(parts);
	}
	return UNRESOLVED;
}

/** The callee's name: `f(…)` → `f`, `a.b.f(…)` → `f`. */
function calleeName(call: ts.CallExpression): string | null {
	const c = call.expression;
	if (ts.isIdentifier(c)) return c.text;
	if (ts.isPropertyAccessExpression(c)) return c.name.text;
	return null;
}

/** The name of the nearest named function (declaration, method, or const-bound arrow/function) around `n`. */
function enclosingFunctionName(n: ts.Node): string | null {
	for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
		if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name && ts.isIdentifier(p.name)) return p.name.text;
		if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) {
			return p.parent.name.text;
		}
	}
	return null;
}

const RAW_INSERT = /insert\s+into\s+"?authz_activity_log"?/i;

/** The text of a template or string node, substitutions dropped. */
function templateText(n: ts.Node): string | null {
	if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
	if (ts.isTemplateExpression(n)) return [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(" ");
	return null;
}

/** True when `path` is a test module, which the census does not read. */
function isTestModule(path: string): boolean {
	return /\.test\.tsx?$/.test(path) || /\.spec\.tsx?$/.test(path);
}

/**
 * Takes the census over `paths` (repo-relative module paths — the caller expands the boundary), reading
 * them and anything they import through `load`.
 */
export function takeIdentityEmitCensus(paths: readonly string[], load: SourceLoader): IdentityEmitCensus {
	const modules = new Modules(load);
	const census: IdentityEmitCensus = { modules: [], alerts: [], activity: [], forwarders: [], unresolved: [], rawWrites: [] };
	const emitters = new Set<string>(ALERT_EMITTERS);

	for (const path of paths) {
		if (isTestModule(path)) continue;
		const sf = modules.get(path);
		if (!sf) throw new Error(`identity census: ${path} could not be read`);
		census.modules.push(path);
		const site = (n: ts.Node): Site => `${path}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
		const unresolved = (n: ts.Node) => census.unresolved.push({ site: site(n), text: n.getText(sf) });

		const visit = (n: ts.Node): void => {
			const text = templateText(n);
			if (text !== null && RAW_INSERT.test(text)) {
				const fn = enclosingFunctionName(n);
				if (!fn || !Object.hasOwn(ACTIVITY_RECORDERS, fn)) census.rawWrites.push(site(n));
			}
			if (ts.isCallExpression(n)) {
				const name = calleeName(n);
				const [only] = n.arguments;
				if (name === "insert" && n.arguments.length === 1 && only && ts.isIdentifier(only) && only.text === "authzActivityLog") {
					census.rawWrites.push(site(n));
				}
				if (name && emitters.has(name)) {
					const keyArg = n.arguments[1];
					const r = keyArg ? resolveStrings(modules, sf, keyArg) : UNRESOLVED;
					if (r.kind === "values") for (const key of r.values) census.alerts.push({ key, site: site(n) });
					else if (r.kind === "forward") census.forwarders.push(site(n));
					else unresolved(keyArg ?? n);
				}
				const shape = name && Object.hasOwn(ACTIVITY_RECORDERS, name) ? ACTIVITY_RECORDERS[name] : undefined;
				if (shape) {
					let action: Resolved;
					let resourceType: Resolved;
					if (shape.kind === "positional") {
						const actionArg = n.arguments[1];
						const resourceArg = n.arguments[2];
						action = actionArg ? resolveStrings(modules, sf, actionArg) : UNRESOLVED;
						const resourceObj = resourceArg ? objectLiteralOf(modules, sf, resourceArg) : null;
						const typeExpr = resourceObj ? propertyOf(resourceObj.obj, "type") : null;
						const bare = resourceArg ? unwrap(resourceArg) : null;
						resourceType =
							resourceObj && typeExpr
								? resolveStrings(modules, resourceObj.sf, typeExpr)
								: bare && ts.isIdentifier(bare) && isEnclosingParameter(bare)
									? { kind: "forward" }
									: UNRESOLVED;
					} else {
						const input = n.arguments[1] ? objectLiteralOf(modules, sf, n.arguments[1]) : null;
						const actionExpr = input ? propertyOf(input.obj, "action") : null;
						action = input && actionExpr ? resolveStrings(modules, input.sf, actionExpr) : UNRESOLVED;
						resourceType = shape.fixedResourceType
							? { kind: "values", values: [shape.fixedResourceType] }
							: UNRESOLVED;
					}
					if (action.kind === "forward" || resourceType.kind === "forward") census.forwarders.push(site(n));
					else if (action.kind === "values" && resourceType.kind === "values") {
						for (const a of action.values) {
							for (const t of resourceType.values) census.activity.push({ action: a, resourceType: t, site: site(n) });
						}
					} else unresolved(n);
				}
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
	}
	return census;
}

/** What the catalog and the feed lack: alert keys with no catalog entry, activity writes with no label. */
export interface CensusGaps {
	alertsWithoutEntry: { key: string; site: Site }[];
	activityWithoutLabel: ActivityWrite[];
}

/** Checks a census against the alert catalog's keys and the feed's labeller. */
export function gapsOf(
	census: IdentityEmitCensus,
	catalogKeys: ReadonlySet<string>,
	hasFeedLabel: (action: string, resourceType: string) => boolean,
): CensusGaps {
	return {
		alertsWithoutEntry: census.alerts.filter((a) => !catalogKeys.has(a.key)),
		activityWithoutLabel: census.activity.filter((w) => !hasFeedLabel(w.action, w.resourceType)),
	};
}
