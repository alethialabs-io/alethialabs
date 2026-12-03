// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email switch's server actions (app/server/actions/release-emails.ts), with the session
// and Resend's HTTP API stubbed and everything between them real. What must hold: no session, no
// answer; a self-managed or unconfigured instance offers no switch and writes nothing; and both
// actions act on the SESSION's address, never one from the browser.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ getSession: vi.fn(), fetch: vi.fn<typeof fetch>() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));

import { getReleaseEmails, setReleaseEmails } from "@/app/server/actions/release-emails";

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

describe("getReleaseEmails", () => {
	it("answers unauthenticated with no session, and asks Resend nothing", async () => {
		h.getSession.mockResolvedValue(null);
		expect(await getReleaseEmails()).toEqual({ ok: false, error: { kind: "unauthenticated" } });
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it("offers no switch on a self-managed instance", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(await getReleaseEmails()).toEqual({ ok: true, data: { available: false } });
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it("offers no switch before the Resend settings exist", async () => {
		vi.stubEnv("RESEND_RELEASES_SEGMENT_ID", "");
		expect(await getReleaseEmails()).toEqual({ ok: true, data: { available: false } });
	});

	it("reads OFF for an address Resend does not know", async () => {
		h.fetch.mockResolvedValueOnce(json(404, { message: "Contact not found" }));
		expect(await getReleaseEmails()).toEqual({ ok: true, data: { available: true, subscribed: false } });
		expect(calls()).toEqual(["GET https://api.resend.com/contacts/ada%40acme.test"]);
	});

	it("reads ON for a subscribed contact in the release segment", async () => {
		h.fetch
			.mockResolvedValueOnce(json(200, { object: "contact", id: "c_1", email: "ada@acme.test", unsubscribed: false }))
			.mockResolvedValueOnce(json(200, { object: "list", has_more: false, data: [{ id: "seg_releases" }] }));
		expect(await getReleaseEmails()).toEqual({ ok: true, data: { available: true, subscribed: true } });
	});
});

describe("setReleaseEmails", () => {
	it("refuses input that is not a boolean, before any call", async () => {
		// A browser can send anything; Reflect.apply calls the action the way an untyped POST would.
		const result: unknown = await Reflect.apply(setReleaseEmails, undefined, [{ subscribed: "yes" }]);
		expect(result).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it("refuses where release emails are not offered", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(await setReleaseEmails({ subscribed: true })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Release emails are not offered on this instance." },
		});
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it("subscribes the session's own address, creating the contact in the segment", async () => {
		h.fetch.mockResolvedValueOnce(json(404, { message: "Contact not found" })).mockResolvedValueOnce(json(201, { object: "contact", id: "c_1" }));
		expect(await setReleaseEmails({ subscribed: true })).toEqual({ ok: true, data: { subscribed: true } });
		expect(calls()).toEqual(["GET https://api.resend.com/contacts/ada%40acme.test", "POST https://api.resend.com/contacts"]);
		expect(JSON.parse(String(h.fetch.mock.calls[1]?.[1]?.body))).toEqual({
			email: "ada@acme.test",
			unsubscribed: false,
			segments: [{ id: "seg_releases" }],
		});
	});

	it("unsubscribes by leaving the segment", async () => {
		h.fetch
			.mockResolvedValueOnce(json(200, { object: "contact", id: "c_1", email: "ada@acme.test", unsubscribed: false }))
			.mockResolvedValueOnce(json(200, { object: "contact_segment", id: "c_1" }));
		expect(await setReleaseEmails({ subscribed: false })).toEqual({ ok: true, data: { subscribed: false } });
		expect(calls()[1]).toBe("DELETE https://api.resend.com/contacts/ada%40acme.test/segments/seg_releases");
	});

	it("answers unexpected, with a reference, when Resend refuses", async () => {
		h.fetch.mockResolvedValueOnce(json(500, { message: "internal" }));
		const result = await setReleaseEmails({ subscribed: true });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("unexpected");
	});
});
