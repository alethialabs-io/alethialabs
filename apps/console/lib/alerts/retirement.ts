// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Destinations Alethia switched off, and telling their owners — once.
//
// Two kinds of destination are retired (alert_channels.retired_reason):
//   * `type_removed` — a Slack, Rocket.Chat or Discord destination. The migration that retired those
//     types disabled every such row in SQL, because the type is a column it can read.
//   * `teams_connector_url` — a Microsoft Teams destination whose URL is an Office 365 connector URL,
//     retired by Microsoft in May 2026. The URL is inside the encrypted secret, which SQL cannot read,
//     so {@link retireLegacyTeamsChannels} finds and disables them here.
// A retired row is KEPT, not deleted: its delivery history and policy bindings stay readable, and
// the console says why it is off (components/alerts/destination-dialogs.tsx).
//
// {@link notifyRetiredChannelOwners} then emails each affected organization's active owners one
// message listing its retired destinations. It is idempotent and at most once: a row is CLAIMED by
// setting `owners_notified_at` before the mail is sent (FOR UPDATE SKIP LOCKED, so two instances never
// claim one row), and a claimed row is never claimed again. A send that fails is logged, not retried —
// a missed notice is better than a repeated one, and the console shows the state either way. Each pass
// claims at most CLAIM_LIMIT rows, which throttles the mail to the alert sweep's one-minute cadence.
//
// Both run from the alert scheduler (./scheduler.ts) on every sweep; each is a cheap no-op once there
// is nothing left to do.

import { and, eq, isNull, sql } from "drizzle-orm";
import { AlertEmail } from "@/emails/alert";
import { getEmailConfig } from "@repo/email/config";
import { activeOwnerEmails } from "@/lib/authz/member-lifecycle";
import { getAuthConfig } from "@/lib/config/auth";
import { decryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { alertChannels, organization } from "@/lib/db/schema";
import { sendGuardedEmail } from "@/lib/email/guard";
import { log } from "@/lib/observability/log";
import type { AlertChannelRetiredReason, AlertEventContext } from "@/types/jsonb.types";
import { CHANNEL_TYPE_NAMES, isRetiredTeamsUrl } from "./destination-types";
import { orgMemberEmails } from "./recipients";
import type { AlertChannelType } from "@/lib/db/schema/enums";

/** The most retired rows one pass claims for notification. */
const CLAIM_LIMIT = 25;

// Whether this process has already scanned Teams destinations. Once is enough: no write path can
// store a connector URL any more (./destination-write.ts), so the set of such rows only shrinks.
let teamsScanned = false;

/**
 * Disables every Teams destination whose URL is a retired Office 365 connector URL and marks it
 * `teams_connector_url`. Returns how many it retired. A row it cannot decrypt is left alone.
 */
export async function retireLegacyTeamsChannels(): Promise<number> {
	const db = getServiceDb();
	const rows = await db
		.select({ id: alertChannels.id, secret: alertChannels.secret })
		.from(alertChannels)
		.where(and(eq(alertChannels.type, "teams"), isNull(alertChannels.retired_reason)));
	let retired = 0;
	for (const row of rows) {
		if (!row.secret) continue;
		let url: string | undefined;
		try {
			url = decryptSecret(row.secret).url;
		} catch (err) {
			log.warn("[alerts] could not read a Teams destination to check its URL", { channel_id: row.id, err });
			continue;
		}
		if (!url || !isRetiredTeamsUrl(url)) continue;
		const updated = await db
			.update(alertChannels)
			.set({ enabled: false, retired_reason: "teams_connector_url", retired_at: new Date() })
			.where(and(eq(alertChannels.id, row.id), isNull(alertChannels.retired_reason)))
			.returning({ id: alertChannels.id });
		retired += updated.length;
	}
	return retired;
}

/** One retired destination of an organization, as the notice lists it. */
type RetiredRow = {
	id: string;
	org_id: string;
	name: string;
	type: AlertChannelType;
	retired_reason: AlertChannelRetiredReason | null;
};

/** The notice an organization's owners receive about its retired destinations. */
export function retirementNotice(rows: readonly RetiredRow[]): { title: string; summary: string } {
	const lines = rows.map((r) => {
		const why =
			r.retired_reason === "teams_connector_url"
				? "its Office 365 connector URL no longer accepts messages; paste a Teams Workflows webhook URL to turn it back on"
				: `${CHANNEL_TYPE_NAMES[r.type]} destinations are no longer offered`;
		return `"${r.name}" (${CHANNEL_TYPE_NAMES[r.type]}): ${why}.`;
	});
	return {
		title:
			rows.length === 1
				? "An alert destination was switched off"
				: `${rows.length} alert destinations were switched off`,
		summary: `Alethia switched off ${rows.length === 1 ? "this destination" : "these destinations"}, so alerts routed to ${rows.length === 1 ? "it" : "them"} are not being delivered: ${lines.join(" ")} Their policies and delivery history are kept. Route your policies to email, a webhook, PagerDuty, Microsoft Teams, Google Chat or Mattermost.`,
	};
}

/**
 * Claims up to {@link CLAIM_LIMIT} retired destinations whose owners have not been told, and emails
 * each organization's active owners one notice. Returns how many organizations were mailed.
 */
export async function notifyRetiredChannelOwners(): Promise<number> {
	const db = getServiceDb();
	const claimed = await db.execute<RetiredRow>(sql`
		UPDATE ${alertChannels} SET owners_notified_at = now()
		WHERE id IN (
			SELECT id FROM ${alertChannels}
			WHERE retired_reason IS NOT NULL AND owners_notified_at IS NULL
			ORDER BY retired_at NULLS FIRST
			LIMIT ${CLAIM_LIMIT}
			FOR UPDATE SKIP LOCKED
		)
		RETURNING id, org_id, name, type, retired_reason`);
	if (claimed.length === 0) return 0;

	const byOrg = new Map<string, RetiredRow[]>();
	for (const row of claimed) byOrg.set(row.org_id, [...(byOrg.get(row.org_id) ?? []), row]);

	let mailed = 0;
	for (const [orgId, rows] of byOrg) {
		try {
			if ((await emailOwners(orgId, retirementNotice(rows))) > 0) mailed++;
		} catch (err) {
			log.error("[alerts] could not tell an organization's owners about retired destinations", {
				org_id: orgId,
				err,
			});
		}
	}
	return mailed;
}

/** Emails `orgId`'s active owners the notice, linked to its Alerts page. Returns how many were sent. */
async function emailOwners(orgId: string, notice: { title: string; summary: string }): Promise<number> {
	const db = getServiceDb();
	const [org] = await db
		.select({ slug: organization.slug })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	const base = getAuthConfig().baseURL.replace(/\/+$/, "");
	const context: AlertEventContext = {
		title: notice.title,
		summary: notice.summary,
		severity: "warning",
		...(org?.slug ? { link: `${base}/${org.slug}/~/alerts` } : {}),
	};
	const { from, configSet } = getEmailConfig();
	// A personal workspace has no owner membership; its one person is its user (./recipients.ts).
	const owners = await activeOwnerEmails(orgId);
	const recipients = owners.length > 0 ? owners : [...(await orgMemberEmails(orgId))];
	let sent = 0;
	for (const to of recipients) {
		try {
			await sendGuardedEmail({
				from: from.general,
				configurationSetName: configSet.general,
				to,
				subject: `[Alethia] ${notice.title}`,
				react: AlertEmail({ context, eventLabel: notice.title }),
			});
			sent++;
		} catch (err) {
			log.error("[alerts] could not email an owner about retired destinations", { org_id: orgId, err });
		}
	}
	return sent;
}

/** One pass: retire legacy Teams URLs (once per process), then tell owners. Never throws. */
export async function sweepRetiredChannels(): Promise<void> {
	try {
		if (!teamsScanned) {
			await retireLegacyTeamsChannels();
			teamsScanned = true;
		}
		await notifyRetiredChannelOwners();
	} catch (err) {
		log.error("[alerts] retired-destination sweep failed", { err });
	}
}
