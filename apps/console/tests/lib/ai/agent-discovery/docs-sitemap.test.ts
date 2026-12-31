// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The docs sitemap's URLs (apps/docs/lib/sitemap-entries.ts), which apps/docs/app/sitemap.ts serves
// at /docs/sitemap.xml.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

/** Loaded by path at run time, like docs-markdown.test.ts: a static import would type-check a sibling app. */
const loaded: unknown = await import(
	/* @vite-ignore */ join(__dirname, "../../../../../docs/lib/sitemap-entries.ts")
);

/** The docs module's entries for `urls`. */
function entries(urls: readonly string[]): { url: string }[] {
	const fn =
		typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, "sitemapEntries") : undefined;
	if (typeof fn !== "function") throw new Error("sitemap-entries.ts does not export sitemapEntries");
	return z.array(z.object({ url: z.string() }).strict()).parse(Reflect.apply(fn, undefined, [urls]));
}

describe("the docs sitemap", () => {
	it("lists each page once at its production URL under /docs, the home page without a trailing slash", () => {
		expect(entries(["/get-started/install-the-cli", "/", "/agents"])).toEqual([
			{ url: "https://alethialabs.io/docs" },
			{ url: "https://alethialabs.io/docs/agents" },
			{ url: "https://alethialabs.io/docs/get-started/install-the-cli" },
		]);
	});
});
