// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The address one auth page hands to the other in this tab: "no account for this email" → Create an
// account, and the "sign in" / "create an account" switch links under the form.
//
// It used to ride in the URL (`/signup?email=…`). An address in a URL reaches server logs, analytics
// page views and `Referer` headers, so the hand-off is this tab's sessionStorage instead — the same
// store, for the same reason, as the record of a sent code (`sent-code.ts`). A link that arrives
// with `?email=` (an invitation, a marketing link) is still read once, then moved here and taken
// out of the address bar.
//
// When storage is unavailable (a private window, a blocked store) the in-page copy carries it across
// a client navigation; a full reload then simply opens on an empty field.

import { z } from "zod";

/** The sessionStorage key. One address per tab: the latest hand-off is the only one that matters. */
export const PREFILL_EMAIL_KEY = "alethia.sign-in.prefill-email";

/** How long a hand-off stands: long enough to read a page and click, not a standing memory. */
export const PREFILL_EMAIL_TTL_MS = 10 * 60 * 1000;

const recordSchema = z.object({ email: z.string().min(1), at: z.number() });

/** One hand-off. */
type PrefillRecord = z.infer<typeof recordSchema>;

/** The hand-off kept in this page when sessionStorage cannot be used. */
let inPage: PrefillRecord | null = null;

/** Hands `email` to the next auth page this tab opens. An empty address writes nothing. */
export function writePrefillEmail(email: string, now: number = Date.now()): void {
	const trimmed = email.trim();
	if (trimmed === "") return;
	const record: PrefillRecord = { email: trimmed, at: now };
	inPage = record;
	try {
		window.sessionStorage.setItem(PREFILL_EMAIL_KEY, JSON.stringify(record));
	} catch {
		// The in-page copy above carries it.
	}
}

/** The address handed over in this tab within its lifetime, or null. */
export function readPrefillEmail(now: number = Date.now()): string | null {
	let raw: string | null;
	try {
		raw = window.sessionStorage.getItem(PREFILL_EMAIL_KEY);
	} catch {
		// Storage cannot be read at all: the in-page copy is the only one.
		return fresh(inPage, now);
	}
	let record: PrefillRecord | null = null;
	if (raw !== null) {
		try {
			const parsed = recordSchema.safeParse(JSON.parse(raw));
			record = parsed.success ? parsed.data : null;
		} catch {
			record = null;
		}
	}
	return fresh(record, now);
}

/** The record's address while it is within its lifetime, else null. */
function fresh(record: PrefillRecord | null, now: number): string | null {
	if (record === null) return null;
	if (now - record.at > PREFILL_EMAIL_TTL_MS || now < record.at) return null;
	return record.email;
}

/** Forgets the hand-off: the sign-in it was for has finished. */
export function clearPrefillEmail(): void {
	inPage = null;
	try {
		window.sessionStorage.removeItem(PREFILL_EMAIL_KEY);
	} catch {
		// Nothing was stored there.
	}
}
