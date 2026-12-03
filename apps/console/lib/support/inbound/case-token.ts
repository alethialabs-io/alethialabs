// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `[CASE-000123]` subject token (MAIL-S2 #7249). Staff replies carry it in their subject, so a
// customer's reply usually does too; it is the thread rule's SECOND way to find a case, after the
// Message-ID headers, and is honoured only for a sender authorised on that case.

import { caseLabel } from "@repo/support/status";

/** `[CASE-…]` with the digits captured; case-insensitive, because mail clients re-case subjects. */
const CASE_TOKEN = /\[CASE-(\d{1,15})\]/i;

/** The subject token for a case number, as outbound staff replies write it. */
export function caseSubjectToken(caseNumber: number): string {
	return `[${caseLabel(caseNumber)}]`;
}

/**
 * The case number named by the first `[CASE-…]` token in a subject, or null when there is none (or
 * it names zero). Only the first token counts: a forwarded chain can carry several, and the one a
 * client keeps at the front is the one being replied to.
 */
export function parseCaseSubjectToken(subject: string | undefined): number | null {
	const match = subject?.match(CASE_TOKEN);
	if (!match?.[1]) return null;
	const n = Number(match[1]);
	return Number.isSafeInteger(n) && n > 0 ? n : null;
}
