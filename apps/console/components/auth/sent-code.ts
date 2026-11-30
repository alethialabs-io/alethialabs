// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This tab's record of what the server last did for the sign-in form's email step (#6953): it
// emailed a code, or it emailed a "create an account" prompt to an address with no account.
//
// It is the answer the email step's irreversible gate (`sign-in.wizard.ts`) reads. The record is
// written only after the server confirmed the send, so "done" here means the server did it; a
// refresh, Back, or a second Continue with the same address reads it and moves on to the code
// field instead of emailing again. A new code is always one deliberate click: Resend.
//
// Why the tab and not a server question: there is no endpoint that says "a code is waiting for
// this address", and there must not be one — anyone could ask it about anyone. The record is
// keyed by the form's mode, so a "no account" answer on /login never stands in for a send on
// /signup, and by the address, so a different address is a new send.
//
// sessionStorage, not localStorage: the record names an email address and is only ever useful to
// the tab that sent the code. When storage is unavailable (a private window, a blocked store) the
// in-page copy carries it until a reload — after which the step simply asks for one click again.

import { z } from "zod";

/** Where the server's answer to the email step continues. */
type SentRoute = "code" | "no-account";

/** One answer from the server for one address. */
interface SentCode {
	readonly mode: "login" | "signup";
	/** Trimmed and lower-cased. */
	readonly email: string;
	readonly route: SentRoute;
	/** When the server answered, in epoch milliseconds. */
	readonly sentAt: number;
}

/** How long a record stands: the code's own lifetime (`emailOTP.expiresIn` in lib/auth/index.ts). */
export const SENT_CODE_TTL_MS = 10 * 60 * 1000;

/** The sessionStorage key. One record per tab: the latest answer is the only one that matters. */
export const SENT_CODE_KEY = "alethia.sign-in.sent-code";

const recordSchema = z.object({
	mode: z.enum(["login", "signup"]),
	email: z.string(),
	route: z.enum(["code", "no-account"]),
	sentAt: z.number(),
});

/** The record kept in this page when sessionStorage cannot be used. */
let inPage: SentCode | null = null;

/** An address as the record compares it. */
function normalizedEmail(email: string): string {
	return email.trim().toLowerCase();
}

/** The stored record, whatever it is for; null when there is none or it cannot be read. */
function readAny(): SentCode | null {
	let raw: string | null = null;
	try {
		raw = window.sessionStorage.getItem(SENT_CODE_KEY);
	} catch {
		return inPage;
	}
	if (raw === null) return inPage;
	try {
		const parsed = recordSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * The record for this mode and address, or null when the server has not answered for them in this
 * tab within the code's lifetime.
 */
export function readSentCode(mode: SentCode["mode"], email: string, now: number = Date.now()): SentCode | null {
	const record = readAny();
	if (record === null) return null;
	if (record.mode !== mode || record.email !== normalizedEmail(email)) return null;
	if (now - record.sentAt > SENT_CODE_TTL_MS || now < record.sentAt) return null;
	return record;
}

/** Records the server's answer for this mode and address. Call only after the server confirmed it. */
export function writeSentCode(
	mode: SentCode["mode"],
	email: string,
	route: SentRoute,
	now: number = Date.now(),
): void {
	const record: SentCode = { mode, email: normalizedEmail(email), route, sentAt: now };
	inPage = record;
	try {
		window.sessionStorage.setItem(SENT_CODE_KEY, JSON.stringify(record));
	} catch {
		// The in-page copy above carries it.
	}
}

/** Forgets the record: the sign-in it was for has finished. */
export function clearSentCode(): void {
	inPage = null;
	try {
		window.sessionStorage.removeItem(SENT_CODE_KEY);
	} catch {
		// Nothing was stored there.
	}
}
