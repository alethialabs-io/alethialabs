// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The invited address, resolved from the invitation token the link carries.
//
// The invitation email used to link to `/invites/accept?token=…&email=…`, so the address rode in the
// URL into every log line, analytics page view and `Referer` the link touched. The token alone is
// enough: it names one invitation, and the invitation row holds the address. The page resolves it
// here, server-side, and hands it to the screen, which uses it only to prefill sign-in and to name
// the invited address on the wrong-account card.
//
// Who learns what: the token is a random uuid sent only to the invited address, so whoever holds it
// already had the address in front of them (the old link printed both side by side). Only a PENDING,
// UNEXPIRED invitation answers; anything else — not a uuid, no such row, used, withdrawn, expired —
// is null, the same null, so the answer says nothing about which. A read that fails is null too: the
// page then behaves exactly as it does without an address.

import "server-only";

import { and, eq, gt } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { invitation } from "@/lib/db/schema";

/** A uuid in its canonical text form: the only shape an invitation id has. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `raw` could be an invitation token at all; anything else is never sent to the database. */
export function isInvitationToken(raw: string | null | undefined): raw is string {
	return typeof raw === "string" && UUID.test(raw);
}

/** The address a pending, unexpired invitation was sent to, or null. Never throws. */
export async function invitedAddressForToken(
	token: string | null | undefined,
	now: Date = new Date(),
): Promise<string | null> {
	if (!isInvitationToken(token)) return null;
	try {
		const [row] = await getServiceDb()
			.select({ email: invitation.email })
			.from(invitation)
			.where(and(eq(invitation.id, token), eq(invitation.status, "pending"), gt(invitation.expiresAt, now)))
			.limit(1);
		return row?.email ?? null;
	} catch {
		return null;
	}
}
