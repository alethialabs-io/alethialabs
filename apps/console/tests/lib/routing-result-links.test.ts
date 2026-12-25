// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The links a finished deploy offers, on the board and on its job page: the cluster it built and the
// environment's Evidence receipt. Each opens its page's drawer through that page's own URL params,
// so these pin the param names the pages read, not just the paths.

import { describe, expect, it } from "vitest";
import { SELECTION_PARAM } from "@/lib/query/view-url-params";
import { clusterHref, evidenceReceiptHref } from "@/lib/routing";

describe("clusterHref", () => {
	it("is the clusters list with the cluster's drawer open", () => {
		expect(clusterHref("acme", "c-1")).toBe("/acme/~/clusters?selected=c-1");
	});

	it("opens the drawer through the param the list reads", () => {
		const url = new URL(clusterHref("acme", "c 1"), "https://x.test");
		expect(url.searchParams.get(SELECTION_PARAM)).toBe("c 1");
	});
});

describe("evidenceReceiptHref", () => {
	it("is the Evidence page with the environment's drawer open on its receipt", () => {
		expect(evidenceReceiptHref("acme", "env-1")).toBe("/acme/~/evidence?selected=env-1&tab=receipt");
	});

	it("opens the drawer through the params the page reads", () => {
		const url = new URL(evidenceReceiptHref("acme", "env&1"), "https://x.test");
		expect(url.searchParams.get(SELECTION_PARAM)).toBe("env&1");
		expect(url.searchParams.get("tab")).toBe("receipt");
	});
});
