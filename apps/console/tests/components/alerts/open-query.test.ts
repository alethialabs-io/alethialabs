// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Open now's filters (alerts final design §4): the URL's unprefixed `search`, `severity`, `project`
// and `signal` decode to the query the list asks for, so the route prefetches the key the client
// settles on; a severity the URL invents is dropped rather than sent.

import { describe, expect, it } from "vitest";
import { alertsQueriesFromUrl, DEFAULT_OPEN_FILTERS, normalizeOpenQuery } from "@/components/alerts/alerts-query";

describe("Open now's query", () => {
	it("pristine filters ask for the view alone", () => {
		expect(normalizeOpenQuery(DEFAULT_OPEN_FILTERS, "open")).toEqual({ view: "open" });
		expect(normalizeOpenQuery(DEFAULT_OPEN_FILTERS, "resolved")).toEqual({ view: "resolved" });
	});

	it("trims the search, sorts and dedupes each facet, and drops an unknown severity", () => {
		expect(
			normalizeOpenQuery(
				{ search: "  payments ", severity: ["warning", "loud", "critical", "warning"], project: ["b", "a"], signal: [] },
				"open",
			),
		).toEqual({ view: "open", search: "payments", severity: ["critical", "warning"], project: ["a", "b"] });
		expect(normalizeOpenQuery({ ...DEFAULT_OPEN_FILTERS, severity: ["loud"] }, "open")).toEqual({ view: "open" });
	});

	it("a pasted link decodes to the open list's query", () => {
		const q = alertsQueriesFromUrl(new URLSearchParams("search=drift&severity=critical&signal=system.project.drift"));
		expect(q.open).toEqual({ view: "open", search: "drift", severity: ["critical"], signal: ["system.project.drift"] });
	});
});
