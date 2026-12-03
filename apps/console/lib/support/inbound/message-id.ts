// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RFC 5322 Message-ID handling for inbound support email (MAIL-S2 #7249). A Message-ID is the
// THREADING key — matched against `support_messages.email_message_id` — and never the idempotency
// key (senders reuse and omit it; that key is the SES messageId).
//
// One normal form, used both when an id is STORED and when one is LOOKED UP, so the two can only
// meet: angle brackets and whitespace stripped, the local part exact, the domain part lower-cased.

/** RFC 5322's line limit; an id longer than a whole header line is not an id. */
const MAX_MESSAGE_ID_LENGTH = 998;

/** How many thread candidates a single inbound email may ask the database about. */
export const MAX_THREAD_CANDIDATES = 50;

/**
 * The normal form of one Message-ID, or null when there is none: empty, no `@`, an empty local or
 * domain part, or longer than a header line. `<Abc@Mail.Example.COM>` → `Abc@mail.example.com`.
 */
export function normaliseMessageId(raw: string): string | null {
	const stripped = raw.replace(/[<>\s]/g, "");
	if (stripped.length === 0 || stripped.length > MAX_MESSAGE_ID_LENGTH) {
		return null;
	}
	const at = stripped.lastIndexOf("@");
	if (at <= 0 || at === stripped.length - 1) return null;
	return `${stripped.slice(0, at)}@${stripped.slice(at + 1).toLowerCase()}`;
}

/**
 * Every Message-ID in a header value, in the order written, each normalised. Reads the bracketed
 * `<…>` tokens when there are any (which also drops the legacy comment text some clients put after
 * an In-Reply-To id); otherwise splits on whitespace. Accepts the array form a MIME parser returns
 * for `References`.
 */
export function parseMessageIdList(
	value: string | readonly string[] | undefined,
): string[] {
	if (value === undefined) return [];
	const text = typeof value === "string" ? value : value.join(" ");
	const bracketed = text.match(/<[^<>]*>/g);
	const tokens = bracketed ?? text.split(/\s+/);
	const out: string[] = [];
	for (const token of tokens) {
		const id = normaliseMessageId(token);
		if (id !== null) out.push(id);
	}
	return out;
}

/**
 * The ids to try, in the order the thread rule fixes: `In-Reply-To` first, then each `References`
 * id from NEWEST to oldest (References is written oldest-first). Duplicates keep their first
 * position; the list is capped at {@link MAX_THREAD_CANDIDATES} so one email cannot make the
 * lookup unbounded.
 */
export function threadCandidateIds(headers: {
	inReplyTo?: string | readonly string[];
	references?: string | readonly string[];
}): string[] {
	const ordered = [
		...parseMessageIdList(headers.inReplyTo),
		...parseMessageIdList(headers.references).reverse(),
	];
	return [...new Set(ordered)].slice(0, MAX_THREAD_CANDIDATES);
}
