// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// WHO CAN DECIDE, STRUCTURALLY (approvals final design 2026-12-26, security invariants). A decision is
// made by a person in the console, one request at a time. These read the source tree rather than one
// route, so a new API route, MCP tool or RPC procedure that reaches a decision fails here even if
// nobody wrote a test for it:
//
//   - the two decision entry points (`decideApproval`, `decideAccessChange`) are imported by exactly the
//     two console server actions — never by an API route (where a CLI bearer or service token lands),
//     an MCP tool, an RPC procedure or the agent;
//   - each action decides ONE request: its input names a single id, and nothing iterates over decisions;
//   - each action is a server action ("use server"), whose caller is the signed-in browser session the
//     decision then re-checks (decide.ts refuses any non-session credential; decide.test.ts).
//
// The boundary of what is read: every .ts/.tsx under apps/console/{app,lib,components} and the
// repository's ee/, tests excluded. Imports are matched on their specifier and their imported names, so
// a re-export through a barrel is caught where the barrel imports it.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CONSOLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REPO = path.resolve(CONSOLE, "..", "..");

/** Every source file under `dir`, skipping dependencies and build output. */
function sources(dir: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	return entries.flatMap((name) => {
		if (name === "node_modules" || name === ".next" || name.startsWith(".")) return [];
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) return sources(full);
		return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
	});
}

const FILES = [
	...["app", "lib", "components"].flatMap((d) => sources(path.join(CONSOLE, d))),
	...sources(path.join(REPO, "ee")),
];

/** The names `file` imports from a module whose specifier matches `from`. */
function importedNames(text: string, from: RegExp): string[] {
	const names: string[] = [];
	for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g)) {
		if (!from.test(m[2])) continue;
		for (const part of m[1].split(",")) {
			const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
			if (name) names.push(name);
		}
	}
	return names;
}

/** The decision entry points and the modules that define them. */
const ENTRY_POINTS = [
	{ name: "decideApproval", from: /(^@\/lib\/approvals\/decide$|^\.\/decide$|^\.\.\/decide$)/ },
	{ name: "decideAccessChange", from: /(^@\/lib\/approvals\/access-change\/decide$|^\.\/decide$)/ },
] as const;

/** The only files allowed to decide: the console's two server actions. */
const DECIDERS = new Set(["app/server/actions/approvals.ts", "lib/approvals/access-change/actions.ts"]);

describe("only a person in the console decides", () => {
	it("reads a real tree", () => {
		expect(FILES.length).toBeGreaterThan(500);
		expect(FILES.some((f) => f.endsWith(path.join("lib", "approvals", "decide.ts")))).toBe(true);
	});

	it("the decision entry points are imported by the two console server actions and nothing else", () => {
		const importers = new Set<string>();
		for (const file of FILES) {
			const text = readFileSync(file, "utf8");
			for (const entry of ENTRY_POINTS) {
				if (importedNames(text, entry.from).includes(entry.name)) importers.add(path.relative(CONSOLE, file));
			}
		}
		expect([...importers].sort()).toEqual([...DECIDERS].sort());
	});

	it("no API route, MCP tool or RPC procedure names a decision", () => {
		const reach = FILES.filter((f) => {
			const rel = path.relative(CONSOLE, f);
			return rel.startsWith(`app${path.sep}api${path.sep}`) || rel.startsWith(`lib${path.sep}ai${path.sep}`) || rel.startsWith(`lib${path.sep}rpc${path.sep}`);
		});
		expect(reach.length).toBeGreaterThan(50);
		const offenders = reach.filter((f) => /decision:\s*["'](approve|reject)["']/.test(readFileSync(f, "utf8"))).map((f) => path.relative(CONSOLE, f));
		expect(offenders).toEqual([]);
	});

	it.each([...DECIDERS])("%s is a server action that decides one request at a time", (rel) => {
		const text = readFileSync(path.join(CONSOLE, rel), "utf8");
		expect(text.trimStart().split("\n").find((l) => l.trim() && !l.trim().startsWith("//"))).toMatch(/^["']use server["']/);
		// One id in, never a list: there is no batch approve.
		expect(text).not.toMatch(/z\.array\(/);
		expect(text).not.toMatch(/for\s*\([^)]*\bof\b[^)]*\)\s*\{[^}]*decide(Approval|AccessChange)\(/);
		expect(text).not.toMatch(/\.map\([^)]*decide(Approval|AccessChange)\(/);
	});
});
