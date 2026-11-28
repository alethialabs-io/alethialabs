"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Email it" on a guest pass (#8004, gift-design SPEC §3.1): issue one pass from this month's
// allowance and send it to an address, in one step, so the code goes from the server straight into
// the email and never passes through the browser.
//
// The gate is the issuing one (`manage_billing`, hosted only), and the pass is issued by the same
// `issueGuestPass` that "Copy link" uses, under the same allowance lock and rate limit. If the email
// cannot be sent, the pass is revoked again, so a failed send does not spend one of the month's passes.
// The address and the note are used for this one email and are not stored.

import { eq } from "drizzle-orm";
import { z } from "zod";
import { formatDate } from "@repo/format";
import { getEmailConfig } from "@repo/email/config";
import { authorize } from "@/lib/authz/guard";
import { deploymentMode } from "@/lib/billing/config";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { organization, user } from "@/lib/db/schema";
import { sendGuardedEmail } from "@/lib/email/guard";
import { issueGuestPass, revokeGuestPass, type SenderPassView } from "@/lib/gifts/guest-passes";
import { log } from "@/lib/observability/log";
import { GuestPassReceivedEmail, guestPassReceivedSubject } from "@/emails/guest-pass-received";

/** The longest note a sender may add. */
const NOTE_MAX = 500;

/** The request: where to send it, and an optional line from the sender. */
const emailPassInput = z.object({
	email: z.email().max(254),
	note: z.string().trim().max(NOTE_MAX).optional(),
});

/** What emailing a pass answers. */
export type EmailPassResult =
	| { ok: true; pass: SenderPassView }
	| { ok: false; reason: "invalid_input" | "not_paying" | "allowance_used" | "rate_limited" | "send_failed" };

/** The first word of a name, or the whole of it when it is one word. */
function firstWord(name: string): string {
	return name.trim().split(/\s+/)[0] ?? name;
}

/** Issues a guest pass and emails it to `email`. Input: `{ email, note? }`. */
export async function emailGuestPass(input: unknown): Promise<EmailPassResult> {
	const actor = await authorize("manage_billing", { type: "billing" });
	if (deploymentMode() !== "hosted") throw new Error("Guest passes exist only on the hosted service.");
	const parsed = emailPassInput.safeParse(input);
	if (!parsed.success) return { ok: false, reason: "invalid_input" };

	const db = getServiceDb();
	const [sender] = await db.select({ name: user.name }).from(user).where(eq(user.id, actor.userId)).limit(1);
	const [org] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, actor.orgId)).limit(1);
	if (!org) return { ok: false, reason: "not_paying" };

	const issued = await issueGuestPass({ orgId: actor.orgId, userId: actor.userId });
	if (!issued.ok) return issued;

	const senderName = sender?.name?.trim() || org.name;
	const config = getEmailConfig();
	const base = getAuthConfig().baseURL.replace(/\/$/, "");
	try {
		await sendGuardedEmail({
			from: config.from.general,
			configurationSetName: config.configSet.general,
			to: parsed.data.email,
			subject: guestPassReceivedSubject(senderName),
			react: GuestPassReceivedEmail({
				senderName,
				senderFirstName: firstWord(senderName),
				senderOrgName: org.name,
				redeemByLabel: formatDate(issued.pass.expiresAt, "date", "UTC"),
				redeemUrl: `${base}/pass/${encodeURIComponent(issued.code)}`,
				note: parsed.data.note ? parsed.data.note : null,
			}),
			devLog: "guest pass sent",
		});
	} catch (err) {
		// Never the address or the code: the org and the failure only.
		log.error("[gifts] guest pass email failed; revoking the pass", { org_id: actor.orgId, err });
		await revokeGuestPass({ orgId: actor.orgId, userId: actor.userId, passId: issued.pass.id }).catch(() => undefined);
		return { ok: false, reason: "send_failed" };
	}
	return { ok: true, pass: issued.pass };
}
