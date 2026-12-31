// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The public MCP tool reference (apps/docs/content/docs/agents/tools.mdx) and the four pages its
// tools are listed on — read, change, approval and access — against the contract the server lists from
// (lib/ai/mcp/surface.ts). #9419 found the reference saying "26 tools" while the server offered 46, and
// never naming the 20 access tools: the counts were typed by hand and nothing read them. The reference
// was split into the four pages when it reached its word cap (agent-path QA, 2026-12-24). This test
// holds, in both directions:
//
//   1. every tool the contract declares has exactly one table row across the four tool pages — an
//      access tool on the access page, every other tool on one of the other three — and every row
//      names a declared tool;
//   2. each `request_` tool is on the approval page, and only those are: the prefix is how a reader
//      (and a model) tells that a tool acts only after a person approves;
//   3. each count the reference states — the total, the core and access split, how many change nothing
//      and how many of those are reads — is the count the contract gives;
//   4. any other docs page that links the reference and says "N tools" says the same total.
//
// A row is a Markdown table line whose first cell is one backticked tool name. Prose that mentions a
// tool is not a row, so a page can still name a tool in a sentence without listing it twice, and the
// reference's CLI-to-MCP table leads with a CLI command, which is not a tool name.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACCESS_GROUP } from "@/lib/ai/mcp/identity/contract";
import { AGENT_SCOPES, listExternalTools, selectExternalTools, TOOL_GROUPS } from "@/lib/ai/mcp/surface";

const DOCS_ROOT = join(__dirname, "../../../../../docs/content/docs");
const REFERENCE = join(DOCS_ROOT, "agents/tools.mdx");
const READ_PAGE = join(DOCS_ROOT, "agents/read-tools.mdx");
const CHANGE_PAGE = join(DOCS_ROOT, "agents/change-tools.mdx");
const APPROVAL_PAGE = join(DOCS_ROOT, "agents/approval-tools.mdx");
const ACCESS_PAGE = join(DOCS_ROOT, "agents/access-tools.mdx");

/** The pages whose table rows list the tools; the reference itself lists none. */
const TOOL_PAGES = [READ_PAGE, CHANGE_PAGE, APPROVAL_PAGE, ACCESS_PAGE];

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
const accessPage = readFileSync(ACCESS_PAGE, "utf8");
const approvalPage = readFileSync(APPROVAL_PAGE, "utf8");
const toolPageRows = TOOL_PAGES.flatMap((file) => rowNames(readFileSync(file, "utf8")));

/** The declared tool names of `tools`, sorted. */
function sortedNames(tools: readonly { name: string }[]): string[] {
	return tools.map((tool) => tool.name).sort();
}

describe("the MCP tool reference (agents/tools.mdx and its tool pages) — #9419", () => {
	it("has one row for every declared tool, and no row for a tool the server does not offer", () => {
		const rows = toolPageRows;
		expect(rows.filter((name, i) => rows.indexOf(name) !== i)).toEqual([]);
		expect([...rows].sort()).toEqual(sortedNames(declared));
		// The access group on its own page, and the reference itself lists no tool.
		expect([...rowNames(accessPage)].sort()).toEqual(sortedNames(declared.filter((t) => t.group === ACCESS_GROUP)));
		expect(rowNames(page)).toEqual([]);
	});

	it("lists every request_ tool outside the access group on the approval page, and nothing else", () => {
		const requests = declared.filter((tool) => tool.group !== ACCESS_GROUP && tool.name.startsWith("request_"));
		expect([...rowNames(approvalPage)].sort()).toEqual(sortedNames(requests));
	});

	it("states the counts the contract gives", () => {
		const access = declared.filter((tool) => tool.group === ACCESS_GROUP);
		const readonly = selectExternalTools({
			// Every group, so the count is of every declared tool, as the page states it.
			query: { readonly: true, projectId: null, features: [...TOOL_GROUPS] },
			scopes: AGENT_SCOPES,
		});
		const reads = declared.filter((tool) => tool.kind === "read");

		expect(statedCount(page, /offers (\d+) tools:/)).toBe(declared.length);
		expect(statedCount(page, /the (\d+) \[read\]/)).toBe(declared.length - access.length);
		expect(statedCount(page, /and (\d+) \[access tools\]/)).toBe(access.length);
		expect(statedCount(page, /Of these, (\d+) change nothing/)).toBe(readonly.length);
		expect(statedCount(page, /the (\d+) reads, `send_feedback` and `list_more_tools`/)).toBe(reads.length);
		expect(statedCount(page, /^description: .*? (\d+) tools /m)).toBe(declared.length);
		expect(statedCount(accessPage, /^description: The (\d+) tools /m)).toBe(access.length);
	});

	it("is quoted with the same total by every page that links it", () => {
		const drift = mdxFiles(DOCS_ROOT)
			.filter((file) => file !== REFERENCE && !TOOL_PAGES.includes(file))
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
