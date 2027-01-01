// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #10688: the approval engine's Activity rows are written by an OUTBOX flushed after the caller's
// transaction commits (lib/approvals/events.ts). `requestApproval` and `decideApproval` require the
// outbox, so forgetting it is a type error — but a caller could still build its own `new ApprovalOutbox()`
// and never flush it, and the rows would be silently missing. This walks the SYNTAX TREE of every
// production module under app/, lib/, components/, hooks/ and scripts/, and the repo's test/exercise drivers, and, for every call of either function,
// proves the outbox it passes is the second parameter of the callback handed to `withApprovalRecord` —
// the only function that flushes after the commit. Structure, not a text search: an alias, a wrapper or
// a locally built outbox all fail it.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const CONSOLE = join(__dirname, "..", "..", "..");
/** The console's production code and scripts, plus the repo's exercise drivers that call the engine. */
const ROOTS = ["app", "lib", "components", "hooks", "scripts", join("..", "..", "test", "exercise")];

/** The engine functions, the module each is defined in, and which argument is the outbox. */
const ENGINE: Record<string, { module: string; outboxIndex: number }> = {
	requestApproval: { module: "@/lib/approvals/request", outboxIndex: 3 },
	decideApproval: { module: "@/lib/approvals/decide", outboxIndex: 4 },
};

/** Every production .ts/.tsx file under the roots. */
function sources(): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			if (name === "node_modules" || name.startsWith(".")) continue;
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
		}
	};
	for (const root of ROOTS) walk(join(CONSOLE, root));
	return out;
}

/** The local names `file` binds to each engine function by import (an alias included). */
function importedEngine(file: ts.SourceFile): Map<string, string> {
	const names = new Map<string, string>();
	for (const stmt of file.statements) {
		if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
		const spec = stmt.moduleSpecifier.text;
		const bindings = stmt.importClause?.namedBindings;
		if (!bindings || !ts.isNamedImports(bindings)) continue;
		for (const el of bindings.elements) {
			const imported = (el.propertyName ?? el.name).text;
			const engine = ENGINE[imported];
			if (engine && (spec === engine.module || spec.endsWith(engine.module.replace("@/", "/apps/console/")) || spec.endsWith(engine.module.slice(1)))) {
				names.set(el.name.text, imported);
			}
		}
	}
	return names;
}

/** The nearest function (arrow, expression or declaration) enclosing `node`. */
function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
	for (let n = node.parent; n; n = n.parent) {
		if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return n;
	}
	return null;
}

/** Whether `fn` is the second argument of a call of `withApprovalRecord`. */
function isWithApprovalRecordCallback(fn: ts.FunctionLikeDeclaration): boolean {
	const call = fn.parent;
	return (
		ts.isCallExpression(call) &&
		ts.isIdentifier(call.expression) &&
		call.expression.text === "withApprovalRecord" &&
		call.arguments[1] === fn
	);
}

/** One call of an engine function, and why its outbox is (or is not) flushed. */
interface EngineCall {
	where: string;
	fn: string;
	problem: string | null;
}

/** Every engine call in the console's production code. */
function engineCalls(): EngineCall[] {
	const calls: EngineCall[] = [];
	for (const path of sources()) {
		const text = readFileSync(path, "utf8");
		const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
		const local = importedEngine(file);
		if (local.size === 0) continue;
		const visit = (node: ts.Node) => {
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && local.has(node.expression.text)) {
				const name = local.get(node.expression.text) ?? "";
				const { line } = file.getLineAndCharacterOfPosition(node.getStart());
				const where = `${relative(CONSOLE, path)}:${line + 1}`;
				calls.push({ where, fn: name, problem: outboxProblem(node, ENGINE[name]?.outboxIndex ?? -1) });
			} else if (ts.isIdentifier(node) && local.has(node.text) && !ts.isImportSpecifier(node.parent) && !ts.isCallExpression(node.parent)) {
				// The function passed around as a value (a wrapper, a re-export, a callback) escapes this proof.
				const { line } = file.getLineAndCharacterOfPosition(node.getStart());
				calls.push({ where: `${relative(CONSOLE, path)}:${line + 1}`, fn: local.get(node.text) ?? "", problem: "the engine function is used as a value, not called" });
			}
			ts.forEachChild(node, visit);
		};
		visit(file);
	}
	return calls;
}

/** Why the outbox at `index` of `call` is not the flushed one, or null when it is. */
function outboxProblem(call: ts.CallExpression, index: number): string | null {
	const arg = call.arguments[index];
	if (!arg) return "no outbox argument";
	if (!ts.isIdentifier(arg)) return "the outbox is not the callback's parameter (an expression was passed)";
	const fn = enclosingFunction(call);
	if (!fn) return "not inside a function";
	if (!isWithApprovalRecordCallback(fn)) return "not inside a withApprovalRecord callback";
	const param = fn.parameters[1];
	if (!param || !ts.isIdentifier(param.name) || param.name.text !== arg.text) {
		return "the outbox is not the withApprovalRecord callback's second parameter";
	}
	return null;
}

describe("every caller of the approval engine flushes its outbox after the commit", () => {
	const calls = engineCalls();

	it("finds the callers (the walk is not vacuous)", () => {
		const files = new Set(calls.map((c) => c.where.replace(/:\d+$/, "")));
		for (const known of [
			"app/server/actions/approvals.ts",
			"app/api/approvals/route.ts",
			"lib/agent/approval-request.ts",
			"lib/ai/mcp/approval-store.ts",
			"lib/git/sync/approval.ts",
			"scripts/cli-demo-approval.mts",
			"../../test/exercise/state/api/world.mts",
		]) {
			expect(files).toContain(known);
		}
		expect(calls.map((c) => c.fn)).toEqual(expect.arrayContaining(["requestApproval", "decideApproval"]));
	});

	it("passes the withApprovalRecord callback's outbox at every call", () => {
		const unflushed = calls.filter((c) => c.problem !== null).map((c) => `${c.where} ${c.fn}: ${c.problem}`);
		expect(unflushed).toEqual([]);
	});

	it("the proof rejects a call whose outbox is built locally (the check can fail)", () => {
		const src = `import { requestApproval } from "@/lib/approvals/request";
async function f(tx, actor, input) { return requestApproval(tx, actor, input, new ApprovalOutbox()); }`;
		const file = ts.createSourceFile("x.ts", src, ts.ScriptTarget.Latest, true);
		let problem: string | null = "not found";
		const visit = (n: ts.Node) => {
			if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "requestApproval") problem = outboxProblem(n, 3);
			ts.forEachChild(n, visit);
		};
		visit(file);
		expect(problem).toMatch(/not the callback's parameter/);
	});

	it("the proof rejects an outbox that is a withActorScope callback's, not withApprovalRecord's", () => {
		const src = `import { decideApproval } from "@/lib/approvals/decide";
const r = withActorScope(actor, async (tx, outbox) => decideApproval(tx, d, id, input, outbox));`;
		const file = ts.createSourceFile("x.ts", src, ts.ScriptTarget.Latest, true);
		let problem: string | null = "not found";
		const visit = (n: ts.Node) => {
			if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "decideApproval") problem = outboxProblem(n, 4);
			ts.forEachChild(n, visit);
		};
		visit(file);
		expect(problem).toMatch(/not inside a withApprovalRecord callback/);
	});
});
