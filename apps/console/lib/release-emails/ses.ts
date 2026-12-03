// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SESv2 contact calls behind the release-email switch: GetContact, CreateContact, UpdateContact
// on the signed-in person's own address in the contact list ALETHIA_SES_CONTACT_LIST. It uses the
// SES sender credentials the console already sends mail with (ALETHIA_SES_*), whose IAM user may only
// touch contacts in that one list. Nothing here sends mail, and nothing logs an address or a key.

import {
	AlreadyExistsException,
	CreateContactCommand,
	GetContactCommand,
	NotFoundException,
	SESv2Client,
	UpdateContactCommand,
	type TopicPreference,
} from "@aws-sdk/client-sesv2";
import type { ReleaseEmailsConfig } from "./config";
import { ContactExistsError, type ReleaseContact, type ReleaseContacts, type TopicStatus } from "./subscription";

/** The minimal client surface used here, so a test can pass `{ send }`. */
export interface SesSender {
	send(command: object): Promise<unknown>;
}

/** Narrows an unknown SDK answer to an object. */
function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

/** Our topic list in SES's shape. */
function toTopicPreferences(topics: TopicStatus[]): TopicPreference[] {
	return topics.map((t) => ({ TopicName: t.name, SubscriptionStatus: t.status }));
}

/** An SESv2 client for the release-email settings: explicit sender keys when set, else the AWS chain. */
export function releaseEmailsSesClient(config: ReleaseEmailsConfig): SESv2Client {
	return new SESv2Client({
		region: config.region,
		...(config.accessKeyId && config.secretAccessKey
			? { credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } }
			: {}),
	});
}

/** {@link ReleaseContacts} over an SESv2 client, for the contact list `contactList`. */
export function createReleaseContacts(client: SesSender, contactList: string): ReleaseContacts {
	return {
		async getContact(email) {
			let answer: unknown;
			try {
				answer = await client.send(new GetContactCommand({ ContactListName: contactList, EmailAddress: email }));
			} catch (err) {
				if (err instanceof NotFoundException) return null;
				throw err;
			}
			const r = record(answer);
			const prefs = Array.isArray(r.TopicPreferences) ? r.TopicPreferences.map(record) : [];
			const contact: ReleaseContact = {
				email,
				unsubscribeAll: r.UnsubscribeAll === true,
				topics: prefs
					.filter((p) => typeof p.TopicName === "string")
					.map((p) => ({ name: String(p.TopicName), status: p.SubscriptionStatus === "OPT_IN" ? "OPT_IN" : "OPT_OUT" })),
			};
			if (typeof r.AttributesData === "string") contact.attributesData = r.AttributesData;
			return contact;
		},
		async createContact(email, topics) {
			try {
				await client.send(
					new CreateContactCommand({
						ContactListName: contactList,
						EmailAddress: email,
						TopicPreferences: toTopicPreferences(topics),
						UnsubscribeAll: false,
					}),
				);
			} catch (err) {
				if (err instanceof AlreadyExistsException) throw new ContactExistsError();
				throw err;
			}
		},
		async updateContact(contact) {
			await client.send(
				new UpdateContactCommand({
					ContactListName: contactList,
					EmailAddress: contact.email,
					TopicPreferences: toTopicPreferences(contact.topics),
					UnsubscribeAll: contact.unsubscribeAll,
					...(contact.attributesData !== undefined ? { AttributesData: contact.attributesData } : {}),
				}),
			);
		},
	};
}

/** The switch's contacts for these settings: the real SES client over the configured list. */
export function releaseContactsFor(config: ReleaseEmailsConfig): ReleaseContacts {
	return createReleaseContacts(releaseEmailsSesClient(config), config.contactList);
}
