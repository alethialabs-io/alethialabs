// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › Classification's normalize step and link reader: the route prefetches
// `classificationQueryFromUrl(link)` and the manager keys on `normalizeClassificationQuery(search)`,
// so the two must agree on every link or the first paint fetches again.

import { describe, expect, it } from "vitest";
import {
	classificationQueryFromUrl,
	normalizeClassificationQuery,
} from "@/components/classification/classification-filters";

/** A link's params, as the route and the client both read them. */
function link(query: string) {
	const params = new URLSearchParams(query);
	return { get: (name: string) => params.get(name) };
}

describe("normalizeClassificationQuery", () => {
	it("trims the search and drops it when blank, so a blank search shares the pristine key", () => {
		expect(normalizeClassificationQuery("  env ")).toEqual({ search: "env" });
		expect(normalizeClassificationQuery("   ")).toEqual({});
		expect(normalizeClassificationQuery("")).toEqual({});
	});
});

describe("classificationQueryFromUrl", () => {
	it("reads the link's search, and nothing else, into the input the manager keys on", () => {
		expect(classificationQueryFromUrl(link("search=%20team%20&selected=abc&value=def"))).toEqual({ search: "team" });
		expect(classificationQueryFromUrl(link("selected=abc"))).toEqual({});
	});
});
