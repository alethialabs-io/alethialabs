// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The threading headers of an outbound staff reply (MAIL-L4 #7251; contract #7249 §5 "Outbound
// half"), so the customer's answer comes back through support@ → SES and lands on the same case.
//
// SES REPLACES any Message-ID a sender supplies with its own, and refuses one as a custom header on
// Simple content (docs.aws.amazon.com/ses/latest/dg/header-fields.html). So the id we generate for a
// reply is not its Message-ID; it is carried as the NEWEST entry of `References`, which SES passes
// through. A mail client answering the reply writes `References: <our list> <SES's Message-ID>`, and
// the inbound thread rule walks References newest → oldest: SES's id misses, ours hits. The id is
// stored on the staff message (`support_messages.email_message_id`) by the caller, in the same
// normal form the inbound side looks up. The `[CASE-…]` subject token stays the second way in.

import { caseLabel } from "./status";

/** The domain generated reply ids live under. */
export const OUTBOUND_MESSAGE_ID_DOMAIN = "alethialabs.io";

/** At most this many earlier ids are carried in References (newest kept). */
export const MAX_REFERENCES = 20;

/** SES's limit on one header value. */
const MAX_HEADER_VALUE = 995;

/** What a staff reply email carries for threading. */
export interface StaffReplyThreading {
	/** The id to store on the staff message, normalised: `<uuid>@alethialabs.io`, no brackets. */
	emailMessageId: string;
	/** Extra headers for `sendEmail({ headers })`: `References`, plus `In-Reply-To` when known. */
	headers: Record<string, string>;
	/** The subject, guaranteed to carry the `[CASE-000123]` token. */
	subject: string;
}

/**
 * Threading for one staff reply. `threadIds` are the case's stored `email_message_id`s, oldest
 * first (customer emails and earlier staff replies); the newest becomes `In-Reply-To`. `uuid` is
 * the caller's fresh random UUID (server-side; this package does not pick a randomness source).
 */
export function staffReplyThreading(args: {
	caseNumber: number;
	subject: string;
	threadIds: readonly string[];
	uuid: string;
}): StaffReplyThreading {
	const emailMessageId = `${args.uuid}@${OUTBOUND_MESSAGE_ID_DOMAIN}`;
	const earlier = args.threadIds
		.filter((id) => id.length <= 400 && /^[^\s<>@]+@[^\s<>@]+$/.test(id))
		.slice(-MAX_REFERENCES);
	const newest = earlier[earlier.length - 1];
	// SES caps a header value at 995 characters: the oldest ids go first, ours never does.
	let references = [...earlier, emailMessageId].map((id) => `<${id}>`);
	while (references.join(" ").length > MAX_HEADER_VALUE && references.length > 1) {
		references = references.slice(1);
	}
	const headers: Record<string, string> = { References: references.join(" ") };
	if (newest !== undefined) headers["In-Reply-To"] = `<${newest}>`;
	const token = `[${caseLabel(args.caseNumber)}]`;
	const subject = args.subject.includes(token) ? args.subject : `${token} ${args.subject}`;
	return { emailMessageId, headers, subject };
}
