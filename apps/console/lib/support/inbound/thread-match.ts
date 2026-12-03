// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The thread rule for inbound support email (MAIL-S2 #7249): which case, if any, a message lands
// on. First hit wins:
//
//   1. In-Reply-To, then References newest → oldest, against support_messages.email_message_id;
//   2. a `[CASE-000123]` token in the subject;
//   3. no hit, sender resolved            ⇒ a new case;
//   4. sender unauthenticated or unknown  ⇒ no case, `unmatched`, held for staff.
//
// Steps 1 and 2 are honoured only when the sender is the case's requester or a member of its org:
// otherwise the rule FALLS THROUGH, because a guessed or leaked Message-ID must not let a stranger
// inject into someone's case. A hit on a `closed` case opens a new case naming the old one.

import { nextStatusAfterCustomerReply } from "@repo/support/status";
import { threadCandidateIds } from "./message-id";
import { normaliseSenderAddress } from "./sender";
import { parseCaseSubjectToken } from "./case-token";
import type {
	InboundCaseRef,
	InboundSender,
	SupportInboundDirectory,
} from "./types";

/** Where an inbound message goes. */
export type ThreadMatch =
	| {
			kind: "append";
			case: InboundCaseRef;
			via: "message_id" | "subject_token";
			/** The case's status after this customer reply (resolved/pending_customer → pending_support). */
			nextStatus: InboundCaseRef["status"];
			sender: InboundSender;
	  }
	| {
			kind: "new_case";
			/** Set when the reply was addressed to a `closed` case; the new case's context names it. */
			previousCase: InboundCaseRef | null;
			sender: InboundSender;
	  }
	| { kind: "unmatched"; reason: "unauthenticated" | "unknown_sender" };

/** Whether `sender` may add to `c`: its requester, or a member of its org. */
export function senderMayReplyTo(sender: InboundSender, c: InboundCaseRef): boolean {
	if (c.userId === sender.userId) return true;
	return c.orgId !== null && sender.orgIds.includes(c.orgId);
}

/** The pre-fetched facts {@link matchThread} decides over. */
export interface ThreadMatchInput {
	/** DMARC PASS (see `assessInboundTrust`). An unauthenticated sender is never resolved. */
	authenticated: boolean;
	/** The user resolved from `From:`, or null. Ignored when not authenticated. */
	sender: InboundSender | null;
	/** From `threadCandidateIds`: In-Reply-To, then References newest → oldest. */
	candidateIds: readonly string[];
	casesByMessageId: ReadonlyMap<string, InboundCaseRef>;
	/** The case named by the subject token, if the subject carried one that exists. */
	caseByToken: InboundCaseRef | null;
}

/** The thread rule over facts already fetched. Pure; see the file comment for the order. */
export function matchThread(input: ThreadMatchInput): ThreadMatch {
	if (!input.authenticated) return { kind: "unmatched", reason: "unauthenticated" };
	const { sender } = input;
	if (sender === null) return { kind: "unmatched", reason: "unknown_sender" };

	const hit = (c: InboundCaseRef, via: "message_id" | "subject_token"): ThreadMatch =>
		c.status === "closed"
			? { kind: "new_case", previousCase: c, sender }
			: { kind: "append", case: c, via, nextStatus: nextStatusAfterCustomerReply(c.status), sender };

	for (const id of input.candidateIds) {
		const c = input.casesByMessageId.get(id);
		if (c && senderMayReplyTo(sender, c)) return hit(c, "message_id");
	}
	if (input.caseByToken && senderMayReplyTo(sender, input.caseByToken)) {
		return hit(input.caseByToken, "subject_token");
	}
	return { kind: "new_case", previousCase: null, sender };
}

/**
 * The thread rule end to end: resolves the sender (only when authenticated), fetches the candidate
 * cases through `directory`, then decides with {@link matchThread}. The lookups it skips are the
 * point — an unauthenticated sender's address is never even resolved.
 */
export async function matchInboundThread(
	directory: SupportInboundDirectory,
	mail: {
		authenticated: boolean;
		from: string;
		subject: string | undefined;
		inReplyTo: string | readonly string[] | undefined;
		references: string | readonly string[] | undefined;
	},
): Promise<ThreadMatch> {
	if (!mail.authenticated) return { kind: "unmatched", reason: "unauthenticated" };
	const address = normaliseSenderAddress(mail.from);
	const sender = address === null ? null : await directory.resolveSender(address);
	if (sender === null) return { kind: "unmatched", reason: "unknown_sender" };

	const candidateIds = threadCandidateIds(mail);
	const casesByMessageId =
		candidateIds.length > 0
			? await directory.casesByEmailMessageId(candidateIds)
			: new Map<string, InboundCaseRef>();
	const token = parseCaseSubjectToken(mail.subject);
	const caseByToken = token === null ? null : await directory.caseByNumber(token);

	return matchThread({
		authenticated: true,
		sender,
		candidateIds,
		casesByMessageId,
		caseByToken,
	});
}
