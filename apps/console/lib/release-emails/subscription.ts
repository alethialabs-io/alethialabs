// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rules behind the account dialog's "Release emails" switch, over a small SES contact interface
// (lib/release-emails/ses.ts implements it with SESv2). The list is the SES contact list
// (ALETHIA_SES_CONTACT_LIST) with the topic `releases`, whose default is OPT_OUT; SES is the only
// record, so the console stores nothing.
//
//   READ   ON only when the contact exists, has NOT unsubscribed from everything, and holds the
//          `releases` topic as OPT_IN. Anything else is OFF, the opt-in default.
//   ON     the signed-in person, at their own verified address, asked for it: that is consent. A new
//          contact is created with `releases` OPT_IN; an existing one gets `releases` OPT_IN and its
//          unsubscribe-all cleared, because flipping the switch is an explicit request by the owner
//          of the address. Other topics and the contact's attributes are kept.
//   OFF    `releases` becomes OPT_OUT. The contact is NOT deleted, so the opt-out stays on record.

/** The topic release emails are sent under. */
export const RELEASES_TOPIC = "releases";

/** One topic preference, as SES holds it. */
export interface TopicStatus {
	name: string;
	status: "OPT_IN" | "OPT_OUT";
}

/** A contact, as far as the switch cares. */
export interface ReleaseContact {
	email: string;
	unsubscribeAll: boolean;
	topics: TopicStatus[];
	/** Kept as SES holds it, so an update never drops it. */
	attributesData?: string;
}

/** The SES contact calls the switch makes. */
export interface ReleaseContacts {
	/** The contact, or null when SES has none. */
	getContact(email: string): Promise<ReleaseContact | null>;
	/** Creates a contact with these topic preferences and unsubscribe-all off. */
	createContact(email: string, topics: TopicStatus[]): Promise<void>;
	/** Replaces a contact's topic preferences and unsubscribe-all flag, keeping its attributes. */
	updateContact(contact: ReleaseContact): Promise<void>;
}

/** What the switch shows: hidden where release emails are not offered, else on or off. */
export type ReleaseEmailsState = { available: false } | { available: true; subscribed: boolean };

/** `topics` with {@link RELEASES_TOPIC} set to `status`, every other topic kept. */
export function withReleasesTopic(topics: TopicStatus[], status: TopicStatus["status"]): TopicStatus[] {
	return [...topics.filter((t) => t.name !== RELEASES_TOPIC), { name: RELEASES_TOPIC, status }];
}

/** Whether `email` gets release emails. */
export async function readReleaseSubscription(ses: ReleaseContacts, email: string): Promise<boolean> {
	const contact = await ses.getContact(email);
	if (!contact || contact.unsubscribeAll) return false;
	return contact.topics.some((t) => t.name === RELEASES_TOPIC && t.status === "OPT_IN");
}

/** Turns release emails on or off for `email`, by the rules above. */
export async function writeReleaseSubscription(ses: ReleaseContacts, email: string, subscribed: boolean): Promise<void> {
	const contact = await ses.getContact(email);
	if (!subscribed) {
		if (!contact) return;
		await ses.updateContact({ ...contact, topics: withReleasesTopic(contact.topics, "OPT_OUT") });
		return;
	}
	if (!contact) {
		await ses.createContact(email, [{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
		return;
	}
	await ses.updateContact({ ...contact, unsubscribeAll: false, topics: withReleasesTopic(contact.topics, "OPT_IN") });
}
