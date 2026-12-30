// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The links a finished deploy offers, on the board and on its job page: the cluster it built and the
// environment's Evidence receipt. Each opens its page's drawer through that page's own URL params,
// so these pin the param names the pages read, not just the paths.

import { describe, expect, it } from "vitest";
import { readView } from "@/components/evidence/evidence-url";
import { clusterHref, evidenceReceiptHref } from "@/lib/routing";

describe("clusterHref", () => {
	it("is the cluster's own page", () => {
		expect(clusterHref("acme", "c-1")).toBe("/acme/~/clusters/c-1");
	});

	it("encodes the id as one path segment", () => {
		const url = new URL(clusterHref("acme", "c/1"), "https://x.test");
		expect(url.pathname).toBe("/acme/~/clusters/c%2F1");
	});
});

describe("evidenceReceiptHref", () => {
	it("is the Evidence page with the environment selected and its Receipt window open", () => {
		expect(evidenceReceiptHref("acme", "env-1")).toBe("/acme/~/evidence?env=env-1&open=receipt");
	});

	it("opens the window through the params the page reads", () => {
		const url = new URL(evidenceReceiptHref("acme", "env&1"), "https://x.test");
		const view = readView(url.searchParams);
		expect(view.env).toBe("env&1");
		expect(view.open).toBe("receipt");
	});
});
