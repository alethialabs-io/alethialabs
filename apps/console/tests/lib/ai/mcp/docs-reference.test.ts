// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The public MCP tool reference (apps/docs/content/docs/agents/tools.mdx) against the contract the
// server lists from (lib/ai/mcp/surface.ts). #9419 found the page saying "26 tools" while the server
// offered 46, and never naming the 20 access tools: the counts were typed by hand and nothing read
// them. This test holds, in both directions:
//
//   1. every tool the contract declares has exactly one table row on the page, and every row names a
//      declared tool;
//   2. each count the page states — the total, the core and access split, how many change nothing
//      and how many of those are reads — is the count the contract gives;
//   3. any other docs page that links the reference and says "N tools" says the same total.
//
// A row is a Markdown table line whose first cell is one backticked tool name. Prose that mentions a
// tool is not a row, so a page can still name a tool in a sentence without listing it twice.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACCESS_GROUP } from "@/lib/ai/mcp/identity/contract";
import { AGENT_SCOPES, listExternalTools, selectExternalTools } from "@/lib/ai/mcp/surface";

const DOCS_ROOT = join(__dirname, "../../../../../docs/content/docs");
const REFERENCE = join(DOCS_ROOT, "agents/tools.mdx");

/** The tool names the page's table rows lead with, in page order (duplicates kept). */
function rowNames(page: string): string[] {
	return page
		.split("\n")
		.map((line) => /^\| `([a-z_]+)` \|/.exec(line)?.[1])
		.filter((name): name is string => name !== undefined);
}

/** The integer the first match of `pattern` captures, or a throw naming the missing sentence. */
function statedCount(page: string, pattern: RegExp): number {
	const match = pattern.exec(page);
	if (!match?.[1]) throw new Error(`the reference no longer states ${pattern}`);
	return Number(match[1]);
}

/** Every .mdx file under `dir`. */
function mdxFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return mdxFiles(path);
		return entry.endsWith(".mdx") ? [path] : [];
	});
}

const declared = listExternalTools();
const page = readFileSync(REFERENCE, "utf8");

describe("the MCP tool reference (agents/tools.mdx) — #9419", () => {
	it("has one row for every declared tool, and no row for a tool the server does not offer", () => {
		const rows = rowNames(page);
		expect(rows.filter((name, i) => rows.indexOf(name) !== i)).toEqual([]);
		expect([...rows].sort()).toEqual(declared.map((tool) => tool.name).sort());
	});

	it("states the counts the contract gives", () => {
		const access = declared.filter((tool) => tool.group === ACCESS_GROUP);
		const readonly = selectExternalTools({
			query: { readonly: true, projectId: null, features: null },
			scopes: AGENT_SCOPES,
		});
		const reads = declared.filter((tool) => tool.kind === "read");

		expect(statedCount(page, /offers the (\d+) tools below/)).toBe(declared.length);
		expect(statedCount(page, /below: (\d+) that work with/)).toBe(declared.length - access.length);
		expect(statedCount(page, /and (\d+) \[access tools\]/)).toBe(access.length);
		expect(statedCount(page, /Of these, (\d+) change nothing/)).toBe(readonly.length);
		expect(statedCount(page, /the (\d+) reads and `send_feedback`/)).toBe(reads.length);
		expect(statedCount(page, /^description: .*? (\d+) tools /m)).toBe(declared.length);
	});

	it("is quoted with the same total by every page that links it", () => {
		const drift = mdxFiles(DOCS_ROOT)
			.filter((file) => file !== REFERENCE)
			.flatMap((file) => {
				const text = readFileSync(file, "utf8");
				if (!text.includes("](/agents/tools")) return [];
				return [...text.matchAll(/\b(\d+) tools\b/g)]
					.filter((match) => Number(match[1]) !== declared.length)
					.map((match) => `${file.slice(DOCS_ROOT.length + 1)}: "${match[0]}"`);
			});
		expect(drift).toEqual([]);
	});
});
