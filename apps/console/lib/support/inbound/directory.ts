// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `SupportInboundDirectory` over the service-role database (MAIL-L4 #7251): the three lookups the
// thread rule makes. The inbound path has no session and acts across tenants, so it reads through
// getServiceDb() (RLS-bypass); the tenancy wall here is the thread rule's own authorisation check
// (`senderMayReplyTo`), which needs exactly the facts these lookups return.

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { member, supportCases, supportMessages, user } from "@/lib/db/schema";
import type { InboundCaseRef, InboundSender, SupportInboundDirectory } from "./types";

/** The case columns an {@link InboundCaseRef} is read from. */
const caseRefColumns = {
	id: supportCases.id,
	caseNumber: supportCases.case_number,
	userId: supportCases.user_id,
	orgId: supportCases.org_id,
	status: supportCases.status,
};

/**
 * Whether a stored user email is the sender's address under the sender rule: the local part EXACT,
 * the domain case-insensitive. The query narrows with `lower()` on both sides; this decides.
 */
export function emailMatchesSender(stored: string, address: string): boolean {
	const at = stored.lastIndexOf("@");
	if (at <= 0) return false;
	return `${stored.slice(0, at)}@${stored.slice(at + 1).toLowerCase()}` === address;
}

/** The directory over `db` (the service-role connection in production, a test DB in tests). */
export function createSupportInboundDirectory(db: Db): SupportInboundDirectory {
	return {
		async resolveSender(address: string): Promise<InboundSender | null> {
			const rows = await db
				.select({ id: user.id, email: user.email })
				.from(user)
				.where(
					and(
						eq(user.emailVerified, true),
						eq(sql`lower(${user.email})`, address.toLowerCase()),
					),
				)
				.limit(5);
			const match = rows.filter((r) => emailMatchesSender(r.email, address));
			// `user.email` is unique, so two hits only differ by local-part case: ambiguous, refuse.
			if (match.length !== 1 || !match[0]) return null;
			const userId = match[0].id;
			const orgs = await db
				.select({ orgId: member.organizationId })
				.from(member)
				.where(and(eq(member.userId, userId), eq(member.status, "active")));
			return { userId, orgIds: orgs.map((o) => o.orgId) };
		},

		async casesByEmailMessageId(
			ids: readonly string[],
		): Promise<ReadonlyMap<string, InboundCaseRef>> {
			const out = new Map<string, InboundCaseRef>();
			if (ids.length === 0) return out;
			const rows = await db
				.select({ messageId: supportMessages.email_message_id, ...caseRefColumns })
				.from(supportMessages)
				.innerJoin(supportCases, eq(supportCases.id, supportMessages.case_id))
				.where(
					and(
						isNotNull(supportMessages.email_message_id),
						inArray(supportMessages.email_message_id, [...ids]),
					),
				);
			for (const { messageId, ...ref } of rows) {
				if (messageId !== null) out.set(messageId, ref);
			}
			return out;
		},

		async caseByNumber(caseNumber: number): Promise<InboundCaseRef | null> {
			const [row] = await db
				.select(caseRefColumns)
				.from(supportCases)
				.where(eq(supportCases.case_number, caseNumber))
				.limit(1);
			return row ?? null;
		},
	};
}
