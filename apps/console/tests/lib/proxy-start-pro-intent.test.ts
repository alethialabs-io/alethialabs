// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one-time note that someone chose Pro on an onboarding page from before the first-run redraw
// (lib/billing/start-pro-intent.ts). The proxy turns the new organization's first page into the
// "Start Pro" modal once and clears the note in the same response, so nothing downstream has to read
// the organization list for the note to go away.

import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { startProIntentTarget } from "@/lib/billing/start-pro-intent";

const SESSION = "better-auth.session_token=s";

/** A request for `path` carrying `cookie`, plus any other headers. */
const at = (path: string, cookie: string, headers: Record<string, string> = {}) =>
	new NextRequest(new Request(`https://console.example.invalid${path}`, { headers: { cookie, ...headers } }));

describe("startProIntentTarget", () => {
	it("sends exactly the noted organization's first page to its modal", () => {
		expect(startProIntentTarget("/acme/~/new", "acme")).toBe("/acme?start=pro");
	});

	it("leaves every other page, another organization, and a malformed note alone", () => {
		expect(startProIntentTarget("/acme", "acme")).toBeNull();
		expect(startProIntentTarget("/blue/~/new", "acme")).toBeNull();
		expect(startProIntentTarget("/acme/~/new", undefined)).toBeNull();
		expect(startProIntentTarget("//evil/~/new", "/evil")).toBeNull();
	});
});

describe("the proxy acts on the note once", () => {
	it("redirects to the modal and clears the note in the same response", async () => {
		const res = await proxy(at("/acme/~/new", `${SESSION}; alethia_start_pro=acme`));
		expect(res.status).toBe(307);
		expect(res.headers.get("location")).toBe("https://console.example.invalid/acme?start=pro");
		expect(res.headers.get("set-cookie")).toMatch(/alethia_start_pro=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
	});

	it("does nothing without a session, on a prefetch, or for another organization", async () => {
		for (const res of await Promise.all([
			proxy(at("/acme/~/new", "alethia_start_pro=acme")),
			proxy(at("/acme/~/new", `${SESSION}; alethia_start_pro=acme`, { "next-router-prefetch": "1" })),
			proxy(at("/blue/~/new", `${SESSION}; alethia_start_pro=acme`)),
		])) {
			expect(res.headers.get("location")).toBeNull();
			expect(res.headers.get("set-cookie") ?? "").not.toMatch(/alethia_start_pro/);
		}
	});
});
