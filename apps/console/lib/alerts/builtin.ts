// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The built-in rule "Problems with alerting" (design: alerts-final-2026-12-26 §2). It watches the
// alerting itself — a destination whose deliveries are being given up, a rule sending too much — and
// it cannot be edited, turned off or deleted, because a destination that is down cannot be its own
// alarm. It has no alert_rules row: its alerts carry `rule_key = builtin:problems-with-alerting` and
// no rule id, they show in-app (Open now and the bell), and the organization's owners and admins are
// emailed directly when one opens — never through a destination, so a failing destination cannot
// swallow the alert about itself.

import { eq } from "drizzle-orm";
import { AlertEmail } from "@/emails/alert";
import { getEmailConfig } from "@repo/email/config";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import type { AlertChannelType, AlertSeverity } from "@/lib/db/schema/enums";
import { sendGuardedEmail } from "@/lib/email/guard";
import { log } from "@/lib/observability/log";
import type { AlertEventContext } from "@/types/jsonb.types";
import { CHANNEL_TYPE_NAMES } from "./destination-types";
import { builtinRuleKey, markNotified, raiseAlert, resolveAlert } from "./lifecycle";
import { ownerAndAdminEmails } from "./recipients";

/** The `rule_key` of the built-in rule's alerts. */
export const PROBLEMS_RULE_KEY = builtinRuleKey("problems-with-alerting");

/** The signal raised when a destination's deliveries are given up. */
export const DESTINATION_FAILING_KEY = "system.alerts.destination_failing";

/** The subject key of a destination's condition. */
export function destinationSubject(channelId: string): string {
	return `channel:${channelId}`;
}

/** The Alerts page of an organization, opened on one alert. */
async function alertLink(orgId: string, alertId: string): Promise<string | undefined> {
	const [org] = await getServiceDb()
		.select({ slug: organization.slug })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	if (!org?.slug) return undefined;
	const base = getAuthConfig().baseURL.replace(/\/+$/, "");
	return `${base}/${org.slug}/~/alerts?alert=${encodeURIComponent(alertId)}`;
}

/** A built-in condition to raise. */
interface BuiltinProblem {
	orgId: string;
	signal: string;
	subjectKey: string;
	severity: AlertSeverity;
	context: AlertEventContext;
}

/**
 * Raises a built-in problem. When it OPENS an alert (not a repeat, which only counts), the owners and
 * admins are emailed once. Never throws: the caller is the delivery path or a sweep.
 */
export async function raiseBuiltinProblem(problem: BuiltinProblem): Promise<void> {
	try {
		const raised = await raiseAlert({
			orgId: problem.orgId,
			ruleId: null,
			ruleKey: PROBLEMS_RULE_KEY,
			signal: problem.signal,
			subjectKey: problem.subjectKey,
			severity: problem.severity,
			context: { ...problem.context, severity: problem.severity, subject_key: problem.subjectKey },
		});
		if (!raised.created) return;
		const link = await alertLink(problem.orgId, raised.alert.id);
		const context: AlertEventContext = {
			...raised.alert.context,
			alert_id: raised.alert.id,
			...(link ? { link } : {}),
		};
		if ((await emailOwnersAndAdmins(problem.orgId, context)) > 0) await markNotified([raised.alert.id]);
	} catch (err) {
		log.error(`[alerts] could not raise a built-in problem (${problem.signal})`, {
			org_id: problem.orgId,
			event_key: problem.signal,
			err,
		});
	}
}

/** Emails the organization's owners and admins one alert. Returns how many were sent. */
async function emailOwnersAndAdmins(orgId: string, context: AlertEventContext): Promise<number> {
	const { from, configSet } = getEmailConfig();
	let sent = 0;
	for (const to of await ownerAndAdminEmails(orgId)) {
		try {
			await sendGuardedEmail({
				from: from.general,
				configurationSetName: configSet.general,
				to,
				subject: `[Alethia] ${context.title}`,
				react: AlertEmail({ context, eventLabel: "Problems with alerting" }),
				devLog: context.severity,
			});
			sent++;
		} catch (err) {
			log.error("[alerts] could not email an owner or admin about a problem with alerting", { org_id: orgId, err });
		}
	}
	return sent;
}

/** A destination whose delivery was just given up. */
export interface FailingDestination {
	id: string;
	org_id: string;
	name: string;
	type: AlertChannelType;
}

/**
 * Raises "Destination failing" for a destination whose delivery was given up after every retry.
 * Repeats (more deliveries given up) bump the one alert; the next successful delivery resolves it.
 */
export function raiseDestinationFailing(channel: FailingDestination, lastError: string): Promise<void> {
	const typeName = CHANNEL_TYPE_NAMES[channel.type];
	return raiseBuiltinProblem({
		orgId: channel.org_id,
		signal: DESTINATION_FAILING_KEY,
		subjectKey: destinationSubject(channel.id),
		severity: "critical",
		context: {
			title: `Destination failing: ${channel.name}`,
			summary: `Alethia tried to deliver to ${channel.name} (${typeName}) for about 30 minutes and gave up. Alerts routed only to it are reaching nobody. Last error: ${lastError}`,
			resource_type: "alert_channel",
			resource_id: channel.id,
		},
	});
}

/** Resolves "Destination failing" for a destination that just delivered. Never throws. */
export async function resolveDestinationFailing(orgId: string, channelId: string): Promise<void> {
	await resolveAlert(orgId, DESTINATION_FAILING_KEY, destinationSubject(channelId));
}
