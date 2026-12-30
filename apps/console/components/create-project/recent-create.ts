// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The project this tab just created, so that Back from its canvas says so instead of showing a fresh
// form one press away from a second project.
//
// Kept in `sessionStorage` (this tab only) for 30 minutes, under the org's slug: the project's slug
// and name, and when it was made. Nothing secret, and parsed on the way back in, because storage is
// input like any other.

import { z } from "zod";

/** How long after a create its notice is still shown. */
const RECENT_CREATE_TTL_MS = 30 * 60 * 1000;

/** The storage key for `orgSlug`'s most recent create in this tab. */
function storageKey(orgSlug: string): string {
	return `alethia:created-project:${orgSlug}`;
}

const recentCreateSchema = z.object({
	slug: z.string().min(1),
	name: z.string().min(1),
	at: z.number().int().positive(),
});

/** A project this tab created a moment ago. */
export type RecentCreate = z.infer<typeof recentCreateSchema>;

/** Records the project just created in `orgSlug`. A browser that refuses storage records nothing. */
export function rememberCreate(orgSlug: string, created: RecentCreate): void {
	try {
		window.sessionStorage.setItem(storageKey(orgSlug), JSON.stringify(created));
	} catch {
		// Storage refused (private mode, quota): Back then shows the plain form, as before.
	}
}

/** The stored record for `orgSlug`, as stored, or null. A string, so it is a stable snapshot to render from. */
export function recentCreateRaw(orgSlug: string): string | null {
	try {
		return window.sessionStorage.getItem(storageKey(orgSlug));
	} catch {
		return null;
	}
}

/** The project a stored record names, when it parses and is under 30 minutes old at `now`; else null. */
export function parseRecentCreate(raw: string | null, now: number): RecentCreate | null {
	if (raw === null) return null;
	try {
		const parsed = recentCreateSchema.safeParse(JSON.parse(raw));
		if (!parsed.success || now - parsed.data.at > RECENT_CREATE_TTL_MS) return null;
		return parsed.data;
	} catch {
		return null;
	}
}

/** Forgets `orgSlug`'s recent create: the person chose to start another project. */
export function forgetCreate(orgSlug: string): void {
	try {
		window.sessionStorage.removeItem(storageKey(orgSlug));
	} catch {
		// Nothing to forget in a browser that refuses storage.
	}
}
