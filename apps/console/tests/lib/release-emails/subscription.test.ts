// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email rules over the SES contact list (lib/release-emails/subscription.ts) and their
// SESv2 calls (lib/release-emails/ses.ts), against fakes. What must hold: a missing contact reads ON
// (account holders are subscribed by default), an existing one only while it has not unsubscribed
// from everything and holds `releases` OPT_IN; ON opts in, clearing unsubscribe-all; OFF records
// OPT_OUT, creating the contact if needed, and never deletes one; and the default (ensure) creates a
// contact only when none exists, never touching one that exists.

import { CreateContactCommand, GetContactCommand, NotFoundException, UpdateContactCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it, vi } from "vitest";
import { createReleaseContacts } from "@/lib/release-emails/ses";
import {
	ensureReleaseContact,
	RELEASES_TOPIC,
	readReleaseSubscription,
	type ReleaseContact,
	writeReleaseSubscription,
} from "@/lib/release-emails/subscription";
import { fakeContacts } from "./fake-contacts";

const ADA = "ada@acme.test";

/** A contact for Ada with the given state. */
function ada(unsubscribeAll: boolean, releases: "OPT_IN" | "OPT_OUT" | null, extra: Partial<ReleaseContact> = {}): ReleaseContact {
	return {
		email: ADA,
		unsubscribeAll,
		topics: releases ? [{ name: RELEASES_TOPIC, status: releases }] : [],
		...extra,
	};
}

describe("readReleaseSubscription", () => {
	it.each([
		["no contact (account holders are subscribed by default)", null, true],
		["a contact with no releases preference (the topic defaults to OPT_OUT)", ada(false, null), false],
		["releases OPT_OUT", ada(false, "OPT_OUT"), false],
		["releases OPT_IN but unsubscribed from everything", ada(true, "OPT_IN"), false],
		["releases OPT_IN", ada(false, "OPT_IN"), true],
	])("%s reads %s", async (_name, contact, on) => {
		expect(await readReleaseSubscription(fakeContacts(contact ? [contact] : []), ADA)).toBe(on);
	});
});

describe("writeReleaseSubscription", () => {
	it("ON creates a new contact opted in to releases only", async () => {
		const ses = fakeContacts();
		await writeReleaseSubscription(ses, ADA, true);
		expect(ses.store.get(ADA)).toEqual(ada(false, "OPT_IN"));
	});

	it("ON sets releases OPT_IN and clears unsubscribe-all, keeping other topics and attributes", async () => {
		const ses = fakeContacts([
			ada(true, "OPT_OUT", { topics: [{ name: "other", status: "OPT_IN" }, { name: RELEASES_TOPIC, status: "OPT_OUT" }], attributesData: "{}" }),
		]);
		await writeReleaseSubscription(ses, ADA, true);
		const after = ses.store.get(ADA);
		expect(after?.unsubscribeAll).toBe(false);
		expect(after?.attributesData).toBe("{}");
		expect(after?.topics).toEqual([
			{ name: "other", status: "OPT_IN" },
			{ name: RELEASES_TOPIC, status: "OPT_IN" },
		]);
	});

	it("OFF sets releases OPT_OUT, keeps the contact and its unsubscribe-all as they are", async () => {
		const ses = fakeContacts([ada(false, "OPT_IN")]);
		await writeReleaseSubscription(ses, ADA, false);
		expect(ses.store.get(ADA)).toEqual(ada(false, "OPT_OUT"));
		expect(ses.calls).toEqual(["getContact", "updateContact"]);
	});

	it("OFF for an address SES does not know records the objection: a contact with releases OPT_OUT", async () => {
		const ses = fakeContacts();
		await writeReleaseSubscription(ses, ADA, false);
		expect(ses.store.get(ADA)).toEqual(ada(false, "OPT_OUT"));
		expect(ses.calls).toEqual(["getContact", "createContact"]);
	});
});

describe("ensureReleaseContact (the account-holder default)", () => {
	it("creates a contact opted in to releases only when SES has none", async () => {
		const ses = fakeContacts();
		expect(await ensureReleaseContact(ses, ADA)).toBe("created");
		expect(ses.store.get(ADA)).toEqual(ada(false, "OPT_IN"));
	});

	it.each([
		["turned off (releases OPT_OUT)", ada(false, "OPT_OUT")],
		["unsubscribed from everything", ada(true, "OPT_IN")],
		["unsubscribed from everything and OPT_OUT", ada(true, "OPT_OUT")],
		["a contact with no releases preference", ada(false, null)],
		["already subscribed", ada(false, "OPT_IN")],
	])("never touches an existing contact that is %s", async (_name, contact) => {
		const ses = fakeContacts([contact]);
		expect(await ensureReleaseContact(ses, ADA)).toBe("exists");
		expect(ses.store.get(ADA)).toEqual(contact);
		expect(ses.calls).toEqual(["getContact"]);
	});

	it("leaves a contact created between its read and its write as the other writer left it", async () => {
		const ses = fakeContacts();
		vi.mocked(ses.getContact).mockResolvedValueOnce(null);
		ses.store.set(ADA, ada(false, "OPT_OUT"));
		expect(await ensureReleaseContact(ses, ADA)).toBe("exists");
		expect(ses.store.get(ADA)).toEqual(ada(false, "OPT_OUT"));
	});
});

describe("createReleaseContacts (the SESv2 calls)", () => {
	it("reads a missing contact as null", async () => {
		const client = { send: vi.fn(async () => Promise.reject(new NotFoundException({ message: "no", $metadata: {} }))) };
		expect(await createReleaseContacts(client, "alethia").getContact(ADA)).toBeNull();
	});

	it("reads a contact's unsubscribe-all, topics and attributes", async () => {
		const client = {
			send: vi.fn(async (_command: object) => ({
				UnsubscribeAll: true,
				TopicPreferences: [{ TopicName: RELEASES_TOPIC, SubscriptionStatus: "OPT_IN" }],
				AttributesData: "{}",
			})),
		};
		expect(await createReleaseContacts(client, "alethia").getContact(ADA)).toEqual(ada(true, "OPT_IN", { attributesData: "{}" }));
		expect(client.send.mock.calls[0]?.[0]).toBeInstanceOf(GetContactCommand);
	});

	it("creates and updates in the configured list, on the given address only", async () => {
		const sent: object[] = [];
		const client = {
			send: vi.fn(async (command: object) => {
				sent.push(command);
				return {};
			}),
		};
		const contacts = createReleaseContacts(client, "alethia");
		await contacts.createContact(ADA, [{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
		await contacts.updateContact(ada(false, "OPT_OUT"));
		expect(sent[0]).toBeInstanceOf(CreateContactCommand);
		expect(Reflect.get(sent[0] ?? {}, "input")).toEqual({
			ContactListName: "alethia",
			EmailAddress: ADA,
			TopicPreferences: [{ TopicName: RELEASES_TOPIC, SubscriptionStatus: "OPT_IN" }],
			UnsubscribeAll: false,
		});
		expect(sent[1]).toBeInstanceOf(UpdateContactCommand);
		expect(Reflect.get(sent[1] ?? {}, "input")).toEqual({
			ContactListName: "alethia",
			EmailAddress: ADA,
			TopicPreferences: [{ TopicName: RELEASES_TOPIC, SubscriptionStatus: "OPT_OUT" }],
			UnsubscribeAll: false,
		});
	});
});
