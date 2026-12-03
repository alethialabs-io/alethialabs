// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release-email switch's rules over the SES contact list (lib/release-emails/subscription.ts) and
// their SESv2 calls (lib/release-emails/ses.ts), against fakes. What must hold: the switch reads ON
// only for a contact that exists, has not unsubscribed from everything, and holds `releases` OPT_IN;
// ON creates the contact opted in, or sets the topic OPT_IN and clears unsubscribe-all, keeping other
// topics and attributes; OFF sets the topic OPT_OUT and never deletes the contact.

import { CreateContactCommand, GetContactCommand, NotFoundException, UpdateContactCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it, vi } from "vitest";
import { createReleaseContacts } from "@/lib/release-emails/ses";
import {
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
		["no contact", null, false],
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

	it("OFF for an address SES does not know creates nothing", async () => {
		const ses = fakeContacts();
		await writeReleaseSubscription(ses, ADA, false);
		expect(ses.store.size).toBe(0);
		expect(ses.calls).toEqual(["getContact"]);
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
