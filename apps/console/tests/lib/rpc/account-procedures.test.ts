// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email switch's read (lib/rpc/procedures/account.ts), with the session and Resend's HTTP
// API stubbed and everything between them real. What must hold: where release emails are not offered
// the answer is `available: false` and Resend is not asked; with no session there is no answer; and
// the state is read for the SESSION's address.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ getSession: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));

import { readReleaseEmails } from "@/lib/rpc/procedures/account";

/** A JSON answer from the stubbed Resend API. */
function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The method and URL of every Resend call made. */
function calls(): string[] {
	return h.fetch.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url)}`);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
	vi.stubEnv("RESEND_RELEASES_API_KEY", "re_test");
	vi.stubEnv("RESEND_RELEASES_SEGMENT_ID", "seg_releases");
	vi.stubGlobal("fetch", h.fetch);
	h.getSession.mockResolvedValue({ user: { id: "u-ada", email: "ada@acme.test" } });
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("readReleaseEmails", () => {
	it("answers unauthenticated with no session, and asks Resend nothing", async () => {
		h.getSession.mockResolvedValue(null);
		await expect(readReleaseEmails()).rejects.toThrow();
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it("offers no switch on a self-managed instance", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(await readReleaseEmails()).toEqual({ available: false });
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it("offers no switch before the Resend settings exist", async () => {
		vi.stubEnv("RESEND_RELEASES_SEGMENT_ID", "");
		expect(await readReleaseEmails()).toEqual({ available: false });
	});

	it("reads OFF for an address Resend does not know", async () => {
		h.fetch.mockResolvedValueOnce(json(404, { message: "Contact not found" }));
		expect(await readReleaseEmails()).toEqual({ available: true, subscribed: false });
		expect(calls()).toEqual(["GET https://api.resend.com/contacts/ada%40acme.test"]);
	});

	it("reads ON for a subscribed contact in the release segment", async () => {
		h.fetch
			.mockResolvedValueOnce(json(200, { object: "contact", id: "c_1", email: "ada@acme.test", unsubscribed: false }))
			.mockResolvedValueOnce(json(200, { object: "list", has_more: false, data: [{ id: "seg_releases" }] }));
		expect(await readReleaseEmails()).toEqual({ available: true, subscribed: true });
	});
});

