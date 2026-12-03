// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// An in-memory fake of the release-email switch's SES contacts (lib/release-emails/subscription.ts),
// every call recorded. No test talks to AWS.

import { vi } from "vitest";
import { ContactExistsError, type ReleaseContact, type ReleaseContacts, type TopicStatus } from "@/lib/release-emails/subscription";

/** The fake and what it recorded. */
export interface FakeContacts extends ReleaseContacts {
	store: Map<string, ReleaseContact>;
	calls: string[];
}

/** A fake holding `contacts`. */
export function fakeContacts(contacts: ReleaseContact[] = []): FakeContacts {
	const store = new Map(contacts.map((c) => [c.email, c]));
	const calls: string[] = [];
	return {
		store,
		calls,
		getContact: vi.fn(async (email: string) => {
			calls.push("getContact");
			return store.get(email) ?? null;
		}),
		createContact: vi.fn(async (email: string, topics: TopicStatus[]) => {
			calls.push("createContact");
			if (store.has(email)) throw new ContactExistsError();
			store.set(email, { email, unsubscribeAll: false, topics });
		}),
		updateContact: vi.fn(async (contact: ReleaseContact) => {
			calls.push("updateContact");
			store.set(contact.email, contact);
		}),
	};
}
