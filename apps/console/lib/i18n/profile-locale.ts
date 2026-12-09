// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { isLocale, LOCALE_COOKIE, type Locale } from "@/i18n/locales";
import { getServiceDb } from "@/lib/db";
import { profiles } from "@/lib/db/schema";

// The interface language a signed-in user chose, kept on their profile as well as in the
// LOCALE_COOKIE cookie. The cookie is per browser; the profile follows the person, so a choice made
// on a laptop is the language they see on a new phone, and on the laptop again after clearing
// cookies. The cookie still wins when both exist: it is the latest choice made on THIS browser.
//
// The profile row is the user's own (RLS `profile_self`); these helpers go through the service
// connection, as `upsertProfile` does at sign-in, and always filter on the caller-supplied id, which
// every caller takes from the session — never from the browser.

/** The language stored on `userId`'s profile, or null when they have never chosen one. */
export async function readProfileLocale(userId: string): Promise<Locale | null> {
	const [row] = await getServiceDb()
		.select({ locale: profiles.locale })
		.from(profiles)
		.where(eq(profiles.id, userId))
		.limit(1);
	const stored = row?.locale;
	return isLocale(stored) ? stored : null;
}

/** Stores `locale` as `userId`'s interface language. A missing profile row is left missing. */
export async function writeProfileLocale(userId: string, locale: Locale): Promise<void> {
	await getServiceDb().update(profiles).set({ locale }).where(eq(profiles.id, userId));
}

/**
 * The profile's language when this browser has made no choice of its own — no valid LOCALE_COOKIE
 * cookie — so the page can adopt it; null otherwise. Reads the profile only in that case, so a
 * browser that has chosen costs no query.
 */
export async function profileLocaleToAdopt(userId: string): Promise<Locale | null> {
	const cookieStore = await cookies();
	if (isLocale(cookieStore.get(LOCALE_COOKIE)?.value)) return null;
	return readProfileLocale(userId);
}
