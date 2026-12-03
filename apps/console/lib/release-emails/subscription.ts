// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rules behind release emails for ACCOUNT HOLDERS, over a small SES contact interface
// (lib/release-emails/ses.ts implements it with SESv2). The list is the SES contact list
// (ALETHIA_SES_CONTACT_LIST) with the topic `releases`; SES is the only record, so the console
// stores nothing.
//
// Account holders are subscribed BY DEFAULT and may object at any time (the EU "soft opt-in" for
// existing customers): the sign-up page says so, every email carries SES's one-click unsubscribe, and
// the account dialog has a switch. So:
//
//   ENSURE  on sign-up and sign-in, a contact is CREATED with `releases` OPT_IN only when SES has no
//           contact for the address. An existing contact is never touched, so nobody who turned it
//           off, opted out, or unsubscribed from everything is ever subscribed again by this.
//   READ    a missing contact is ON (the default). A contact is ON only while it has NOT unsubscribed
//           from everything and its `releases` topic is OPT_IN.
//   ON      a new contact is created with `releases` OPT_IN; an existing one gets `releases` OPT_IN
//           and its unsubscribe-all cleared, because flipping the switch is an explicit request by
//           the owner of the address. Other topics and the contact's attributes are kept.
//   OFF     `releases` becomes OPT_OUT; a missing contact is created with it OPT_OUT, so the
//           objection is on record before ENSURE could ever create one. Contacts are never deleted.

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
	/** Creates a contact with these topic preferences and unsubscribe-all off. Throws {@link ContactExistsError} if it exists. */
	createContact(email: string, topics: TopicStatus[]): Promise<void>;
	/** Replaces a contact's topic preferences and unsubscribe-all flag, keeping its attributes. */
	updateContact(contact: ReleaseContact): Promise<void>;
}

/** CreateContact found the address already in the list. */
export class ContactExistsError extends Error {
	/** A contact that already exists. */
	constructor() {
		super("the contact already exists");
		this.name = "ContactExistsError";
	}
}

/** What the switch shows: hidden where release emails are not offered, else on or off. */
export type ReleaseEmailsState = { available: false } | { available: true; subscribed: boolean };

/** `topics` with {@link RELEASES_TOPIC} set to `status`, every other topic kept. */
export function withReleasesTopic(topics: TopicStatus[], status: TopicStatus["status"]): TopicStatus[] {
	return [...topics.filter((t) => t.name !== RELEASES_TOPIC), { name: RELEASES_TOPIC, status }];
}

/** Whether `email` gets release emails. A missing contact is ON: account holders are subscribed by default. */
export async function readReleaseSubscription(ses: ReleaseContacts, email: string): Promise<boolean> {
	const contact = await ses.getContact(email);
	if (!contact) return true;
	if (contact.unsubscribeAll) return false;
	return contact.topics.some((t) => t.name === RELEASES_TOPIC && t.status === "OPT_IN");
}

/** Turns release emails on or off for `email`, by the rules above. */
export async function writeReleaseSubscription(ses: ReleaseContacts, email: string, subscribed: boolean): Promise<void> {
	const contact = await ses.getContact(email);
	if (!subscribed) {
		if (!contact) {
			await ses.createContact(email, [{ name: RELEASES_TOPIC, status: "OPT_OUT" }]);
			return;
		}
		await ses.updateContact({ ...contact, topics: withReleasesTopic(contact.topics, "OPT_OUT") });
		return;
	}
	if (!contact) {
		await ses.createContact(email, [{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
		return;
	}
	await ses.updateContact({ ...contact, unsubscribeAll: false, topics: withReleasesTopic(contact.topics, "OPT_IN") });
}

/** What {@link ensureReleaseContact} did. */
export type EnsureOutcome = "created" | "exists";

/**
 * Subscribes an account holder by default: creates the contact with `releases` OPT_IN ONLY when SES
 * has none for `email`. An existing contact, whatever it says, is left exactly as it is.
 */
export async function ensureReleaseContact(ses: ReleaseContacts, email: string): Promise<EnsureOutcome> {
	if (await ses.getContact(email)) return "exists";
	try {
		await ses.createContact(email, [{ name: RELEASES_TOPIC, status: "OPT_IN" }]);
	} catch (err) {
		// Created by someone else between the read and the write: theirs stands.
		if (err instanceof ContactExistsError) return "exists";
		throw err;
	}
	return "created";
}
