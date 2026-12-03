// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Applying the release-email default on sign-up and sign-in (lib/release-emails/auto-subscribe.ts),
// with SES and the user lookup faked. What must hold: it never throws, whatever SES or the database
// does, so it can never fail a sign-up or a sign-in; it never logs an address; only verified,
// deliverable addresses are subscribed; an existing contact is left alone; and each user is asked
// about once per process.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ logError: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: { error: h.logError, info: vi.fn(), warn: vi.fn() } }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import {
	type AutoSubscribeDeps,
	resetReleaseDefaultMemo,
	subscribeAccountByDefault,
	subscribeOnSignIn,
} from "@/lib/release-emails/auto-subscribe";
import { RELEASES_TOPIC } from "@/lib/release-emails/subscription";
import { fakeContacts, type FakeContacts } from "./fake-contacts";

const ADA = { id: "u-ada", email: "ada@acme.io", emailVerified: true };

/** Dependencies over `ses`, with `lookup` answering Ada. */
function deps(ses: FakeContacts | null): AutoSubscribeDeps {
	return { contacts: () => ses, lookup: vi.fn(async () => ADA) };
}

beforeEach(() => {
	resetReleaseDefaultMemo();
	h.logError.mockReset();
});

describe("subscribeAccountByDefault (sign-up)", () => {
	it("creates a contact opted in to releases for a verified address SES does not know", async () => {
		const ses = fakeContacts();
		await subscribeAccountByDefault(ADA, deps(ses));
		expect(ses.store.get("ada@acme.io")?.topics).toEqual([{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
	});

	it("leaves an existing opted-out contact exactly as it is", async () => {
		const existing = { email: "ada@acme.io", unsubscribeAll: true, topics: [{ name: RELEASES_TOPIC, status: "OPT_OUT" as const }] };
		const ses = fakeContacts([existing]);
		await subscribeAccountByDefault(ADA, deps(ses));
		expect(ses.store.get("ada@acme.io")).toEqual(existing);
		expect(ses.calls).toEqual(["getContact"]);
	});

	it("skips an unverified address, an undeliverable one, and an instance without release emails", async () => {
		const ses = fakeContacts();
		await subscribeAccountByDefault({ ...ADA, emailVerified: false }, deps(ses));
		await subscribeAccountByDefault({ id: "u-2", email: "x@e2e.test", emailVerified: true }, deps(ses));
		await subscribeAccountByDefault({ id: "u-3", email: "x@acme.io", emailVerified: true }, deps(null));
		expect(ses.calls).toEqual([]);
	});

	it("does not throw when SES fails, and logs no address", async () => {
		const ses = fakeContacts();
		vi.mocked(ses.getContact).mockRejectedValueOnce(Object.assign(new Error("ada@acme.io throttled"), { name: "TooManyRequestsException" }));
		await expect(subscribeAccountByDefault(ADA, deps(ses))).resolves.toBeUndefined();
		expect(h.logError).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(h.logError.mock.calls)).not.toContain("ada@acme.io");
	});
});

describe("subscribeOnSignIn", () => {
	it("looks a user up once per process, however often they sign in", async () => {
		const ses = fakeContacts();
		const d = deps(ses);
		await subscribeOnSignIn("u-ada", d);
		await subscribeOnSignIn("u-ada", d);
		expect(d.lookup).toHaveBeenCalledTimes(1);
		expect(ses.calls).toEqual(["getContact", "createContact"]);
	});

	it("does not throw when the user lookup fails, and logs no address", async () => {
		const d: AutoSubscribeDeps = { contacts: () => fakeContacts(), lookup: vi.fn(async () => Promise.reject(new Error("db down"))) };
		await expect(subscribeOnSignIn("u-ada", d)).resolves.toBeUndefined();
		expect(h.logError).toHaveBeenCalledTimes(1);
	});

	it("does nothing for a user that no longer exists", async () => {
		const ses = fakeContacts();
		await subscribeOnSignIn("u-gone", { contacts: () => ses, lookup: vi.fn(async () => null) });
		expect(ses.calls).toEqual([]);
	});
});
