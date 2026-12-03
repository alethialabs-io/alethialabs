// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email switch's read (lib/rpc/procedures/account.ts), with the session and the SES
// contacts faked and the rules real. What must hold: where release emails are not offered the answer
// is `available: false` and SES is not asked; with no session there is no answer; and the state is
// read for the SESSION's address.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELEASES_TOPIC } from "@/lib/release-emails/subscription";
import { fakeContacts } from "../release-emails/fake-contacts";

const h = vi.hoisted(() => ({ getSession: vi.fn(), contactsFor: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/release-emails/ses", () => ({ releaseContactsFor: h.contactsFor }));

import { readReleaseEmails } from "@/lib/rpc/procedures/account";

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
	vi.stubEnv("ALETHIA_SES_CONTACT_LIST", "alethia");
	vi.stubEnv("ALETHIA_SES_REGION", "eu-central-1");
	h.contactsFor.mockReturnValue(fakeContacts());
	h.getSession.mockResolvedValue({ user: { id: "u-ada", email: "ada@acme.test" } });
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("readReleaseEmails", () => {
	it("throws with no session, and asks SES nothing", async () => {
		h.getSession.mockResolvedValue(null);
		await expect(readReleaseEmails()).rejects.toThrow();
		expect(h.contactsFor).not.toHaveBeenCalled();
	});

	it("offers no switch on a self-managed instance", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(await readReleaseEmails()).toEqual({ available: false });
		expect(h.contactsFor).not.toHaveBeenCalled();
	});

	it("offers no switch before the SES contact list is configured", async () => {
		vi.stubEnv("ALETHIA_SES_CONTACT_LIST", "");
		expect(await readReleaseEmails()).toEqual({ available: false });
	});

	it("reads ON for an address SES does not know: account holders are subscribed by default", async () => {
		expect(await readReleaseEmails()).toEqual({ available: true, subscribed: true });
	});

	it("reads ON for the session's address opted in to releases", async () => {
		h.contactsFor.mockReturnValue(
			fakeContacts([{ email: "ada@acme.test", unsubscribeAll: false, topics: [{ name: RELEASES_TOPIC, status: "OPT_IN" }] }]),
		);
		expect(await readReleaseEmails()).toEqual({ available: true, subscribed: true });
	});
});
