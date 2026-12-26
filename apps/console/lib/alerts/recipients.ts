// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who an alert email may go to: the organization's own people. An email destination lists addresses,
// and every address must belong to an ACTIVE member of the organization (for a personal workspace,
// whose id is its user's id, that user). It is checked twice:
//   * at save (lib/alerts/destination-write.ts), so an outside address is refused with a reason; and
//   * at send (./channels/email.ts), so a person who left the organization stops receiving its alerts
//     even though the destination still names them.
// Alethia's alert mail goes out from a shared sending account, so it is not a way to mail third parties.

import { and, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { member, user } from "@/lib/db/schema";

/** Normalises an address for comparison (case-insensitive, trimmed). */
function normal(address: string): string {
	return address.trim().toLowerCase();
}

/** The lower-cased addresses of the organization's active members (or the personal workspace's user). */
export async function orgMemberEmails(orgId: string): Promise<Set<string>> {
	const db = getServiceDb();
	const rows = await db
		.select({ email: user.email })
		.from(member)
		.innerJoin(user, eq(member.userId, user.id))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
	const out = new Set(rows.map((r) => normal(r.email)));
	if (out.size === 0) {
		// A personal workspace has no member rows: its org id is its user's id.
		const [self] = await db.select({ email: user.email }).from(user).where(eq(user.id, orgId)).limit(1);
		if (self) out.add(normal(self.email));
	}
	return out;
}

/** The recipients that are not members of the organization (empty when all are). */
export async function nonMemberRecipients(orgId: string, recipients: readonly string[]): Promise<string[]> {
	if (recipients.length === 0) return [];
	const members = await orgMemberEmails(orgId);
	return recipients.filter((r) => !members.has(normal(r)));
}

/** The recipients that are members of the organization now, in their original order. */
export async function memberRecipients(orgId: string, recipients: readonly string[]): Promise<string[]> {
	if (recipients.length === 0) return [];
	const members = await orgMemberEmails(orgId);
	return recipients.filter((r) => members.has(normal(r)));
}

/** What saving an email destination with outside addresses is told. */
export function nonMemberMessage(outside: readonly string[]): string {
	const list = outside.slice(0, 3).join(", ");
	const more = outside.length > 3 ? ` and ${outside.length - 3} more` : "";
	return `Alert email goes only to members of this organization. Not a member: ${list}${more}. Invite them first, or send to a webhook, PagerDuty or chat destination instead.`;
}

/**
 * The built-in "Owners and admins" destination: the addresses of the organization's active owners
 * and admins, read from membership at send time (a personal workspace: its one user).
 */
export async function ownerAndAdminEmails(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ role: member.role, email: user.email })
		.from(member)
		.innerJoin(user, eq(member.userId, user.id))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
	const leads = rows.filter((r) => {
		const role = toPdpRole(r.role);
		return role === "owner" || role === "admin";
	});
	if (leads.length > 0) return leads.map((r) => r.email);
	return rows.length === 0 ? [...(await orgMemberEmails(orgId))] : [];
}
