// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The hand-written agent-facing text that lives OUTSIDE the console, held to the code it describes:
//
//   - the docs site's `/docs/llms.txt` summary and instruction block (apps/docs/app/llms.txt/render-index.ts)
//   - the MCP Registry listing, `server.json`
//
// Both drifted before anything read them. The docs told agents the MCP tools were "read-only" while
// the server declared design, plan, apply-request and destroy-request tools, and both named four
// clouds after Alibaba Cloud was offered. The registry listing then failed its own publish on a
// description over the registry's length limit (2026-12-10), so the registry kept the four-cloud text.
//
// What is checked, against the tool contract (lib/ai/mcp/surface.ts) and the catalog's availability:
//
//   1. each text names every cloud the catalog offers and no cloud it hides;
//   2. the docs never call the MCP tools read-only while the contract declares a write tool, and
//      every tool it names in backticks is a declared tool;
//   3. the listing's description fits the registry's limit.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { REGISTRY_LISTING, REGISTRY_TEXT_MAX } from "@/lib/ai/agent-discovery/registry-listing";
import { listExternalTools } from "@/lib/ai/mcp/surface";
import { CLOUD_AVAILABILITY, CONNECTABLE_CLOUDS, PROVIDERS } from "@/lib/cloud-providers/generated/catalog";

/**
 * The docs module, loaded at run time from its path. A static import would put an apps/docs file in
 * the console's type-check, which the sibling-app lint rule exists to prevent (eslint.config.mjs);
 * the module is pure (no imports), and its two strings are parsed, not assumed.
 */
const DOCS_LLMS_MODULE = join(__dirname, "../../../../../docs/app/llms.txt/render-index.ts");
const { AGENT_INSTRUCTIONS, SUMMARY } = z
	.object({ AGENT_INSTRUCTIONS: z.string().min(1), SUMMARY: z.string().min(1) })
	.parse(await import(/* @vite-ignore */ DOCS_LLMS_MODULE));

/** Whether `text` names `word` as a whole word (case-sensitive, so "DO" is not "do"). */
function names(text: string, word: string): boolean {
	return new RegExp(`(^|[^A-Za-z])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z]|$)`).test(text);
}

/** Whether `text` names a cloud by its full or short name. */
function namesCloud(text: string, slug: (typeof CONNECTABLE_CLOUDS)[number]): boolean {
	return names(text, PROVIDERS[slug].name) || names(text, PROVIDERS[slug].shortName);
}

/** The clouds a text gets wrong: offered and missing, or hidden and named. */
function cloudDrift(text: string): string[] {
	return CONNECTABLE_CLOUDS.flatMap((slug) => {
		const offered = CLOUD_AVAILABILITY[slug] === "available";
		if (offered && !namesCloud(text, slug)) return [`missing offered cloud ${slug}`];
		if (!offered && namesCloud(text, slug)) return [`names hidden cloud ${slug}`];
		return [];
	});
}

const TEXTS = {
	"docs llms.txt summary": SUMMARY,
	"server.json description": REGISTRY_LISTING.description,
};

describe("agent-facing text outside the console matches the code", () => {
	it.each(Object.entries(TEXTS))("%s names exactly the offered clouds", (_label, text) => {
		expect(cloudDrift(text)).toEqual([]);
	});

	it("does not call the MCP tools read-only while the server declares write tools", () => {
		const writes = listExternalTools().filter((tool) => tool.kind === "write");
		expect(writes.length).toBeGreaterThan(0);
		expect(AGENT_INSTRUCTIONS).not.toMatch(/tools (are|is) read[- ]only/i);
		// The instruction names the approval path, so an agent knows a change is possible and gated.
		const declared = new Set(listExternalTools().map((tool) => tool.name));
		expect(declared.has("request_apply")).toBe(true);
		expect(AGENT_INSTRUCTIONS).toContain("`request_apply`");
	});

	it("names only declared tools in the instruction block", () => {
		const declared = new Set(listExternalTools().map((tool) => tool.name));
		// A backticked snake_case word with an underscore is a tool name; CLI flags and URLs are not.
		const named = [...AGENT_INSTRUCTIONS.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1] ?? "");
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((name) => !declared.has(name))).toEqual([]);
	});

	it("keeps the registry listing within the registry's text limits", () => {
		expect(REGISTRY_LISTING.description.length).toBeLessThanOrEqual(REGISTRY_TEXT_MAX);
		expect(REGISTRY_LISTING.title.length).toBeLessThanOrEqual(REGISTRY_TEXT_MAX);
	});
});
