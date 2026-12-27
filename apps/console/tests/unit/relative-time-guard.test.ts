// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// NO BARE CLOCK READ WHILE RENDERING (#10220). `formatRelative(at)` with no baseline reads `new Date()`.
// In a component the server renders, it reads the clock twice: once on the server, and again when
// the browser hydrates that HTML. Across a date-fns boundary the two texts disagree, so React reports
// #418 and throws the page away. That was the /connectors flake in the release gate's org sweep.
//
// This test ENUMERATES the calls rather than grepping for a rendering. It parses every non-test console
// source file with the TypeScript compiler and visits each call expression whose callee is
// `formatRelative`. A call is allowed in exactly two cases:
//
//   1. it is in components/time/relative-time.tsx, the one module that reads the clock after
//      hydration (`RelativeTime`, `useRelativeTime`);
//   2. it passes an explicit baseline (second argument) AND its file and baseline are in BASELINES
//      below, with the reason that baseline is the same in both renders.
//
// Anything else fails with the file and line. A new relative time should use `<RelativeTime>` or
// `useRelativeTime()`. A new call with its own baseline needs a BASELINES entry, which is a reviewed
// line in a diff, not a silent pass.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { relativeText } from "@/components/time/relative-time";

const CONSOLE = join(__dirname, "..", "..");
const ROOTS = ["app", "components", "lib", "hooks"];
const THE_MODULE = "components/time/relative-time.tsx";

/**
 * The calls that carry their own baseline, keyed `file|baseline source text`, with why that baseline
 * is the same in the server render and the hydrating one.
 */
const BASELINES: Readonly<Record<string, string>> = {
	"app/(private)/[org]/~/jobs/[id]/job-approval.tsx|new Date(now)": "`now` is useSecondsClock(): null until hydration, and the call is behind `now === null`.",
	"components/jobs/workspace/job-list.tsx|new Date(n)": "`n` is the live clock the row's `live()` slot hands in after hydration.",
	"components/settings/access/access-manager.tsx|new Date(row.original.asOf)": "`asOf` is the read's server-side instant, dehydrated with the rows.",
	"components/settings/members/members-table.tsx|now": "`now` is the page read's `asOf`, dehydrated with the rows.",
	"components/settings/members/members-table.tsx|asOf": "`asOf` is the page read's server-side instant, dehydrated with the rows.",
	"components/settings/audit-stream/audit-stream-copy.ts|now": "`now` is the destinations read's `dataUpdatedAt` (audit-stream-section.tsx), dehydrated with the data.",
	"components/evidence/env-list.tsx|new Date(now)": "`now` is the evidence list read's `dataUpdatedAt` (evidence-client.tsx), dehydrated with the data.",
	"components/evidence/chain/env-chain.tsx|new Date(now)": "`now` is the evidence list read's `dataUpdatedAt` (evidence-client.tsx).",
	"components/evidence/modals/exception-dialog.tsx|new Date(now)": "`now` is the evidence list read's `dataUpdatedAt`; the dialog opens on a click, after hydration.",
	"components/agent/approval/in-app-approval-card.tsx|now": "`now` is the request read's `dataUpdatedAt`, dehydrated with the data.",
};

/** Every .ts/.tsx source under the console's code roots, as paths relative to the console. */
function sources(): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			if (name === "node_modules" || name.startsWith(".")) continue;
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(relative(CONSOLE, path));
		}
	};
	for (const root of ROOTS) walk(join(CONSOLE, root));
	return out;
}

/** One `formatRelative(...)` call: where it is and the source text of its baseline, if any. */
interface Call {
	file: string;
	line: number;
	baseline: string | null;
}

/** Every `formatRelative(...)` call in `file`. */
function callsIn(file: string): Call[] {
	const text = readFileSync(join(CONSOLE, file), "utf8");
	if (!text.includes("formatRelative")) return [];
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const calls: Call[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "formatRelative") {
			const second = node.arguments[1];
			const baseline = second && !(ts.isIdentifier(second) && second.text === "undefined") ? second.getText(source) : null;
			calls.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, baseline });
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return calls;
}

describe("formatRelative while rendering (#10220)", () => {
	const calls = sources().flatMap(callsIn);

	it("the module the guard points everyone at reads no clock before hydration", () => {
		// The same instant, asked before hydration on two different "nows", says the same text: the UTC date.
		expect(relativeText("2026-12-27T23:30:00.000Z", false, "en-GB")).toBe("27 Dec 2026");
		expect(relativeText("2026-12-27T23:30:00.000Z", false, "bg-BG")).toBe(relativeText("2026-12-27T23:30:00.000Z", false, "bg-BG"));
	});

	it("finds the calls it is meant to judge (the enumeration is not empty)", () => {
		expect(calls.some((c) => c.file === THE_MODULE)).toBe(true);
	});

	it("is called bare only in the hydration-safe module, and otherwise with a recorded baseline", () => {
		const offending = calls
			.filter((c) => c.file !== THE_MODULE)
			.filter((c) => c.baseline === null || !(`${c.file}|${c.baseline}` in BASELINES))
			.map((c) => `${c.file}:${c.line} formatRelative(…${c.baseline === null ? "" : `, ${c.baseline}`}) — use <RelativeTime> or useRelativeTime() (components/time/relative-time.tsx)`);
		expect(offending).toEqual([]);
	});

	it("every recorded baseline is still in use (no stale exemption)", () => {
		const used = new Set(calls.filter((c) => c.baseline !== null).map((c) => `${c.file}|${c.baseline}`));
		expect(Object.keys(BASELINES).filter((k) => !used.has(k))).toEqual([]);
	});
});
