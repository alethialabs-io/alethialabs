// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who an inbound support email is from, and whether that can be believed (MAIL-S2 #7249).
//
// Mail reaches SES through Google Workspace, so SPF on the last hop is Google's and says nothing
// about the sender. The `From:` address is trusted only on a DMARC PASS (DKIM alignment survives
// Workspace forwarding). A spam or virus FAIL rejects the message outright.

import type { SupportInboundVerdicts } from "@repo/support/types";

/** What the verdicts allow the inbound path to do with a message. */
export type InboundTrust =
	| { kind: "reject"; reason: "spam" | "virus" }
	| { kind: "accept"; authenticated: boolean };

/**
 * Decides from the SES verdicts alone. `reject` creates nothing and sends nothing (no backscatter);
 * `accept` with `authenticated: false` is held as `unmatched` for staff. A swept message (all
 * `UNKNOWN`) is accepted but never authenticated.
 */
export function assessInboundTrust(verdicts: SupportInboundVerdicts): InboundTrust {
	if (verdicts.virus === "FAIL") return { kind: "reject", reason: "virus" };
	if (verdicts.spam === "FAIL") return { kind: "reject", reason: "spam" };
	return { kind: "accept", authenticated: verdicts.dmarc === "PASS" };
}

/**
 * The form a sender address is looked up in: trimmed, the local part EXACT (plus-addressing is not
 * stripped), the domain lower-cased. Null when it is not a single `local@domain`. The lookup
 * compares the user's verified email in the same form.
 */
export function normaliseSenderAddress(raw: string): string | null {
	const address = raw.trim();
	if (/\s/.test(address)) return null;
	const at = address.lastIndexOf("@");
	if (at <= 0 || at === address.length - 1) return null;
	const local = address.slice(0, at);
	const domain = address.slice(at + 1);
	if (local.includes("@") || !domain.includes(".")) return null;
	return `${local}@${domain.toLowerCase()}`;
}

/** The subject a case created from email gets: whitespace collapsed, trimmed, at most this long. */
export const MAX_INBOUND_SUBJECT_LENGTH = 200;

/** The subject of a case created from an email with none. */
export const NO_SUBJECT = "(no subject)";

/**
 * A case subject from a `Subject:` header: whitespace runs collapsed, trimmed, cut to 200
 * characters (by code point, so a surrogate pair is never split), `(no subject)` when empty.
 */
export function normaliseInboundSubject(raw: string | undefined): string {
	const collapsed = (raw ?? "").replace(/\s+/g, " ").trim();
	if (collapsed.length === 0) return NO_SUBJECT;
	return Array.from(collapsed)
		.slice(0, MAX_INBOUND_SUBJECT_LENGTH)
		.join("")
		.trimEnd();
}
