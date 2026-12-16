// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `safeFetch(..., { refuseRedirects: true })` — a caller whose URL must be answered where it points
// (the GitOps key-set fetch) gets an error on a redirect instead of a followed hop. Without the option
// the redirect is followed (control). undici is stubbed; targets are public IP literals, which
// `dns.lookup` resolves to themselves without a network.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("undici", () => ({
	Agent: class {
		/** Pool close — nothing to release in the stub. */
		close() {
			return Promise.resolve();
		}
	},
	fetch: vi.fn(async (url: URL) => {
		h.calls.push(url.toString());
		if (url.pathname === "/start") {
			return {
				status: 302,
				ok: false,
				headers: new Headers({ location: "https://8.8.8.8/elsewhere" }),
				body: { cancel: () => Promise.resolve() },
			};
		}
		return { status: 200, ok: true, headers: new Headers(), body: { cancel: () => Promise.resolve() } };
	}),
}));

import { SsrfError, safeFetch } from "@/lib/net/ssrf-guard";

beforeEach(() => {
	h.calls = [];
});

describe("safeFetch refuseRedirects", () => {
	it("refuses a redirect without requesting its target", async () => {
		await expect(safeFetch("https://1.1.1.1/start", undefined, { refuseRedirects: true })).rejects.toBeInstanceOf(
			SsrfError,
		);
		expect(h.calls).toEqual(["https://1.1.1.1/start"]);
	});

	it("follows the redirect when the option is absent (control)", async () => {
		const res = await safeFetch("https://1.1.1.1/start");
		expect(res.status).toBe(200);
		expect(h.calls).toEqual(["https://1.1.1.1/start", "https://8.8.8.8/elsewhere"]);
	});
});
