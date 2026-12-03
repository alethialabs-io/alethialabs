// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email switch's write (app/server/actions/release-emails.ts), with the session and the SES
// contacts faked and the rules between them real. What must hold: no session, no write; a self-managed
// or unconfigured instance writes nothing; input that is not a boolean is refused before SES; and the
// write acts on the SESSION's address, never one from the browser.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELEASES_TOPIC } from "@/lib/release-emails/subscription";
import { fakeContacts, type FakeContacts } from "../lib/release-emails/fake-contacts";

const h = vi.hoisted(() => ({ getSession: vi.fn(), contactsFor: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/release-emails/ses", () => ({ releaseContactsFor: h.contactsFor }));

import { setReleaseEmails } from "@/app/server/actions/release-emails";

let ses: FakeContacts;

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
	vi.stubEnv("ALETHIA_SES_CONTACT_LIST", "alethia");
	vi.stubEnv("ALETHIA_SES_REGION", "eu-central-1");
	ses = fakeContacts();
	h.contactsFor.mockReturnValue(ses);
	h.getSession.mockResolvedValue({ user: { id: "u-ada", email: "ada@acme.test" } });
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("setReleaseEmails", () => {
	it("answers unauthenticated with no session, and asks SES nothing", async () => {
		h.getSession.mockResolvedValue(null);
		expect(await setReleaseEmails({ subscribed: true })).toEqual({ ok: false, error: { kind: "unauthenticated" } });
		expect(h.contactsFor).not.toHaveBeenCalled();
	});

	it("refuses input that is not a boolean, before any SES call", async () => {
		// A browser can send anything; Reflect.apply calls the action the way an untyped POST would.
		const result: unknown = await Reflect.apply(setReleaseEmails, undefined, [{ subscribed: "yes" }]);
		expect(result).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(h.contactsFor).not.toHaveBeenCalled();
	});

	it("refuses where release emails are not offered", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(await setReleaseEmails({ subscribed: true })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Release emails are not offered on this instance." },
		});
		expect(h.contactsFor).not.toHaveBeenCalled();
	});

	it("opts the session's own address in", async () => {
		expect(await setReleaseEmails({ subscribed: true })).toEqual({ ok: true, data: { subscribed: true } });
		expect([...ses.store.keys()]).toEqual(["ada@acme.test"]);
		expect(ses.store.get("ada@acme.test")?.topics).toEqual([{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
	});

	it("opts out without deleting the contact", async () => {
		await setReleaseEmails({ subscribed: true });
		expect(await setReleaseEmails({ subscribed: false })).toEqual({ ok: true, data: { subscribed: false } });
		expect(ses.store.get("ada@acme.test")?.topics).toEqual([{ name: RELEASES_TOPIC, status: "OPT_OUT" }]);
	});

	it("answers unexpected, with a reference, when SES fails", async () => {
		vi.mocked(ses.getContact).mockRejectedValueOnce(new Error("ThrottlingException"));
		const result = await setReleaseEmails({ subscribed: true });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("unexpected");
	});
});
