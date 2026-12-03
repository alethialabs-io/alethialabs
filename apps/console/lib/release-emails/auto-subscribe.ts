// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// Account holders get release emails by default (lib/release-emails/subscription.ts). This is where
// that default is applied: when an account is created, and on every sign-in, which covers accounts
// created before the default existed. Both are BEST-EFFORT and must never slow or fail sign-up or
// sign-in: the work is fire-and-forget, every failure is caught and logged without the address, and
// each user is asked about at most once per process.

import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { user } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { releaseEmailsConfig } from "./config";
import { releaseEmailSkipReason } from "./eligibility";
import { releaseContactsFor } from "./ses";
import { ensureReleaseContact, type ReleaseContacts } from "./subscription";

/** Users this process has already handled; cleared when it grows past {@link MEMO_CAP}. */
const handled = new Set<string>();
/** How many users the memo holds before it starts over. A miss only costs one GetContact. */
const MEMO_CAP = 50_000;

/** The account fields the default needs. */
export interface AccountForReleaseEmails {
	id: string;
	email: string;
	emailVerified: boolean;
}

/** Where the default gets its SES contacts and its user lookup; a test passes fakes. */
export interface AutoSubscribeDeps {
	contacts: () => ReleaseContacts | null;
	lookup: (userId: string) => Promise<AccountForReleaseEmails | null>;
}

/** The real dependencies: the hosted SES contact list, and the user table. */
const realDeps: AutoSubscribeDeps = {
	contacts: () => {
		const config = releaseEmailsConfig();
		return config ? releaseContactsFor(config) : null;
	},
	lookup: async (userId) => {
		const [row] = await getServiceDb()
			.select({ id: user.id, email: user.email, emailVerified: user.emailVerified })
			.from(user)
			.where(eq(user.id, userId))
			.limit(1);
		return row ?? null;
	},
};

/** Marks `id` handled; false when it already was. */
function firstTime(id: string): boolean {
	if (handled.has(id)) return false;
	if (handled.size >= MEMO_CAP) handled.clear();
	handled.add(id);
	return true;
}

/**
 * Applies the default to one account: a verified, deliverable address with no SES contact yet gets
 * one with `releases` OPT_IN. Anything that already exists is left alone. Never throws.
 */
export async function subscribeAccountByDefault(
	account: AccountForReleaseEmails,
	deps: AutoSubscribeDeps = realDeps,
): Promise<void> {
	try {
		if (!account.emailVerified || releaseEmailSkipReason(account.email)) return;
		if (!firstTime(account.id)) return;
		const contacts = deps.contacts();
		if (!contacts) return;
		await ensureReleaseContact(contacts, account.email);
	} catch (err) {
		// The address is deliberately not logged; the error name is enough to see SES is unhappy.
		log.error("[release-emails] default subscription failed", { error: err instanceof Error ? err.name : "unknown" });
	}
}

/** The sign-in variant: looks the user up once per process, then applies the default. Never throws. */
export async function subscribeOnSignIn(userId: string, deps: AutoSubscribeDeps = realDeps): Promise<void> {
	try {
		if (handled.has(userId)) return;
		const account = await deps.lookup(userId);
		if (!account) return;
		await subscribeAccountByDefault(account, deps);
	} catch (err) {
		log.error("[release-emails] sign-in default lookup failed", { error: err instanceof Error ? err.name : "unknown" });
	}
}

/** Forgets every handled user. For tests. */
export function resetReleaseDefaultMemo(): void {
	handled.clear();
}
