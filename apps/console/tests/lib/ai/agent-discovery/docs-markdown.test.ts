// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Markdown an agent reads when it adds `.md` to a docs URL (apps/docs/lib/llm-markdown.ts).
// An agent following those pages on 2026-12-30 found links that dropped the `/docs` base path and
// landed on a 404 or the console's sign-in page, and a limits page that printed raw JSX where its
// tables belong. This holds both repairs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ABUSE_LIMIT_KEYS, ABUSE_LIMITS } from "@/lib/abuse/limits";

const DOCS = join(__dirname, "../../../../../docs");

/**
 * The docs module, loaded at run time rather than by a static import, which would put an apps/docs
 * file in the console's type-check (see llms-facts.test.ts). It is pure; each export is checked to
 * be a function before it is called.
 */
const loaded: unknown = await import(/* @vite-ignore */ join(DOCS, "lib/llm-markdown.ts"));

/** The named export of the docs module, which must be a function. */
function exported(name: string): (...args: unknown[]) => unknown {
	const value = typeof loaded === "object" && loaded !== null && name in loaded ? Reflect.get(loaded, name) : undefined;
	if (typeof value !== "function") throw new Error(`apps/docs/lib/llm-markdown.ts does not export ${name}`);
	return (...args: unknown[]) => Reflect.apply(value, undefined, args);
}

const prefixDocsLinks = (text: string): string => z.string().parse(exported("prefixDocsLinks")(text));
const renderLimitTables = (text: string, limits: unknown): string =>
	z.string().parse(exported("renderLimitTables")(text, limits));

const LIMITS = z
	.object({ limits: z.array(z.object({ env: z.string(), description: z.string() }).loose()).min(1) })
	.parse(JSON.parse(readFileSync(join(DOCS, "generated/abuse-limits.json"), "utf8"))).limits;

describe("docs Markdown for agents", () => {
	it("keeps the /docs base path on root-relative links, and leaves other links alone", () => {
		const text = [
			"See [the CLI](/agents/cli) and [limits](/reference/limits#ceilings).",
			"Pricing is at [pricing](https://alethialabs.io/pricing), a CDN at [x](//cdn.example.com/a).",
		].join("\n");
		expect(prefixDocsLinks(text)).toBe(
			[
				"See [the CLI](/docs/agents/cli) and [limits](/docs/reference/limits#ceilings).",
				"Pricing is at [pricing](https://alethialabs.io/pricing), a CDN at [x](//cdn.example.com/a).",
			].join("\n"),
		);
	});

	it("does not rewrite a link inside a fenced code block", () => {
		const text = "Before [a](/a).\n\n```md\n[b](/b)\n```\n\nAfter [c](/c).";
		expect(prefixDocsLinks(text)).toBe("Before [a](/docs/a).\n\n```md\n[b](/b)\n```\n\nAfter [c](/docs/c).");
	});

	it("renders the limits page's two JSX tables as Markdown, from the generated limits", () => {
		const page = readFileSync(join(DOCS, "content/docs/reference/limits.mdx"), "utf8");
		const out = renderLimitTables(page, LIMITS);
		expect(out).not.toContain("abuseLimits.limits.map");
		expect(out).toContain("| Surface | What is counted | Ceiling | Window | Counted for | Applies to | When you reach it |");
		expect(out).toContain("| Ceiling | Environment variable | Default |");
		// Every ceiling the console enforces is in the Markdown, with its override variable and its text.
		for (const key of ABUSE_LIMIT_KEYS) {
			expect(out).toContain(`\`${ABUSE_LIMITS[key].env}\``);
			expect(out).toContain(ABUSE_LIMITS[key].whenReached);
		}
	});

	it("leaves a table that does not map over the limits as it is", () => {
		const table = "<table><tr><td>x</td></tr></table>";
		expect(renderLimitTables(table, LIMITS)).toBe(table);
	});
});

/** The docs sitemap's entry builder, loaded by path for the same reason as the Markdown module. */
const sitemapModule: unknown = await import(/* @vite-ignore */ join(DOCS, "lib/sitemap-entries.ts"));

/** The sitemap entries for `urls`, as apps/docs/app/sitemap.ts serves them at /docs/sitemap.xml. */
function sitemapEntries(urls: readonly string[]): { url: string }[] {
	const fn =
		typeof sitemapModule === "object" && sitemapModule !== null ? Reflect.get(sitemapModule, "sitemapEntries") : undefined;
	if (typeof fn !== "function") throw new Error("apps/docs/lib/sitemap-entries.ts does not export sitemapEntries");
	return z.array(z.object({ url: z.string() }).strict()).parse(Reflect.apply(fn, undefined, [urls]));
}

describe("the docs sitemap", () => {
	it("lists each page at its production URL under /docs, the home page without a trailing slash", () => {
		expect(sitemapEntries(["/get-started/install-the-cli", "/", "/agents"])).toEqual([
			{ url: "https://alethialabs.io/docs" },
			{ url: "https://alethialabs.io/docs/agents" },
			{ url: "https://alethialabs.io/docs/get-started/install-the-cli" },
		]);
	});
});
