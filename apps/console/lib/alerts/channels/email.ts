// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Email channel. Reuses the SES product stream (lib/email/send.ts) + the alert
// react-email template; recipients are non-secret (channel.config.recipients). With
// no SES configured, sendEmail() logs instead of sending so self-hosters work
// zero-setup. Event type → human label comes from the events util.
//
// Only members of the organization are sent to (../recipients.ts): the list is re-checked at every
// send, so an address whose person left the organization is skipped.

import type { AlertEventContext } from "@/types/jsonb.types";
import { AlertEmail } from "@/emails/alert";
import { getEmailConfig } from "@repo/email/config";
import type { AlertChannel } from "@/lib/db/schema";
import { sendGuardedEmail } from "@/lib/email/guard";
import { memberRecipients, ownerAndAdminEmails } from "../recipients";
import type { ChannelSender } from "./types";
import { TEST_CONTEXT } from "./types";

/**
 * The configured recipients who are members of the channel's organization now — or, for an
 * "Owners and admins" destination, its owners and admins now. Throws if there is nobody to send to.
 */
async function recipients(channel: AlertChannel): Promise<string[]> {
	if (channel.config.audience === "owners_and_admins") {
		const leads = await ownerAndAdminEmails(channel.org_id);
		if (leads.length === 0) throw new Error("this organization has no owner or admin to email");
		return leads;
	}
	const list = channel.config.recipients ?? [];
	if (list.length === 0) {
		throw new Error("email channel has no recipients configured");
	}
	const members = await memberRecipients(channel.org_id, list);
	if (members.length === 0) {
		throw new Error("none of this email channel's recipients is a member of the organization");
	}
	return members;
}

/**
 * Sends the alert email to every recipient. `eventLabel` is derived from the context
 * when it carries an event type indirectly via the title; for the generic path we
 * label by severity, and emit.ts passes a context whose title already names the event.
 */
async function send(
	channel: AlertChannel,
	context: AlertEventContext,
): Promise<void> {
	const { from, configSet } = getEmailConfig();
	const eventLabel = context.title;
	const subject = `[Alethia] ${context.title}`;
	const toList = await recipients(channel);
	await Promise.all(
		toList.map((to) =>
			sendGuardedEmail({
				from: from.general,
				configurationSetName: configSet.general,
				to,
				subject,
				react: AlertEmail({ context, eventLabel }),
				devLog: context.severity,
			}),
		),
	);
}

export const emailSender: ChannelSender = {
	send,
	verify: (channel) => send(channel, TEST_CONTEXT),
};
