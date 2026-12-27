// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's two detail reads (alerts final design §4: `?alert=` and `?delivery=`): one alert
// with every message it caused, and one delivery with its destination and its alert. Service
// connection under an explicit org predicate on EVERY table read: the caller has authorized
// `view_alerts`, and a join on an id alone would let another org's destination name leak in.

import "server-only";
import { and, asc, desc, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	alertChannels,
	alertDeliveries,
	alertDeliveryAttempts,
	alertRules,
	alerts,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import type { AlertChannelType, AlertDeliveryStatus } from "@/lib/db/schema/enums";
import { type OpenAlertRow, queryOpenAlert } from "./alerts-open";

/** One message an alert caused, newest first. */
export interface AlertMessage {
	deliveryId: string;
	/** The signal's emit key. */
	eventKey: string;
	/** What the message said about the alert: it opened, a reminder, or it resolved. */
	kind: "opened" | "reminder" | "resolved";
	status: AlertDeliveryStatus;
	attempts: number;
	at: string;
	channelId: string | null;
	channelName: string | null;
	channelType: AlertChannelType | null;
}

/**
 * What a message said, read from its dedupe key: the resolve (lib/alerts/lifecycle.ts) and the
 * reminders (lib/alerts/reminders.ts) each write their kind into it, the opening message neither.
 */
export function messageKind(dedupeKey: string | null): AlertMessage["kind"] {
	if (!dedupeKey) return "opened";
	if (/:resolved:[^:]*$/.test(dedupeKey)) return "resolved";
	if (/:(reminder|woke):[^:]*$/.test(dedupeKey)) return "reminder";
	return "opened";
}

/** One alert, the rule that raised it, and every message it caused. */
export interface AlertDetail {
	alert: OpenAlertRow;
	rule: { id: string; name: string } | null;
	messages: AlertMessage[];
}

/** The most messages the detail lists; an alert that sent more is summarised by its newest. */
const MESSAGE_CAP = 50;

/** Alert `id` of org `orgId` with its rule and messages, or null when the org has no such alert. */
export async function queryAlertDetail(orgId: string, id: string): Promise<AlertDetail | null> {
	const alert = await queryOpenAlert(orgId, id);
	if (!alert) return null;
	const db = getServiceDb();
	const [[rule], messages] = await Promise.all([
		db
			.select({ id: alertRules.id, name: alertRules.name })
			.from(alerts)
			.innerJoin(alertRules, and(eq(alertRules.id, alerts.rule_id), eq(alertRules.org_id, orgId)))
			.where(and(eq(alerts.org_id, orgId), eq(alerts.id, id)))
			.limit(1),
		db
			.select({
				deliveryId: alertDeliveries.id,
				eventKey: alertDeliveries.event_key,
				dedupeKey: alertDeliveries.dedupe_key,
				status: alertDeliveries.status,
				attempts: alertDeliveries.attempts,
				at: alertDeliveries.created_at,
				channelId: alertChannels.id,
				channelName: alertChannels.name,
				channelType: alertChannels.type,
			})
			.from(alertDeliveries)
			.leftJoin(alertChannels, and(eq(alertChannels.id, alertDeliveries.channel_id), eq(alertChannels.org_id, orgId)))
			.where(and(eq(alertDeliveries.org_id, orgId), eq(alertDeliveries.alert_id, id)))
			.orderBy(desc(alertDeliveries.created_at), desc(alertDeliveries.id))
			.limit(MESSAGE_CAP),
	]);
	return {
		alert,
		rule: rule ?? null,
		messages: messages.map(({ dedupeKey, ...m }) => ({ ...m, kind: messageKind(dedupeKey), at: m.at.toISOString() })),
	};
}

/** One delivery: where it went, what it carried, how its attempts went, and its alert. */
export interface DeliveryDetail {
	id: string;
	eventKey: string;
	title: string;
	status: AlertDeliveryStatus;
	attempts: number;
	maxAttempts: number;
	lastError: string | null;
	createdAt: string;
	sentAt: string | null;
	nextAttemptAt: string | null;
	channel: { id: string; name: string; type: AlertChannelType } | null;
	alert: { id: string; signal: string; projectName: string | null; environmentName: string | null } | null;
	/** Each try, oldest first: the destination's status code when it answered, how long, and what failed. */
	tries: { attempt: number; outcome: string; statusCode: number | null; latencyMs: number; error: string | null; at: string }[];
	/** What was sent, in one line (lib/alerts/attempts.ts): the type, the event key and the title. */
	request: string | null;
}

/** Delivery `id` of org `orgId`, or null when the org has no such delivery. */
export async function queryDeliveryDetail(orgId: string, id: string): Promise<DeliveryDetail | null> {
	const [row] = await getServiceDb()
		.select({
			id: alertDeliveries.id,
			eventKey: alertDeliveries.event_key,
			context: alertDeliveries.context,
			status: alertDeliveries.status,
			attempts: alertDeliveries.attempts,
			maxAttempts: alertDeliveries.max_attempts,
			lastError: alertDeliveries.last_error,
			createdAt: alertDeliveries.created_at,
			sentAt: alertDeliveries.sent_at,
			nextAttemptAt: alertDeliveries.next_attempt_at,
			channelId: alertChannels.id,
			channelName: alertChannels.name,
			channelType: alertChannels.type,
			alertId: alerts.id,
			signal: alerts.signal,
			projectName: projects.project_name,
			environmentName: projectEnvironments.name,
		})
		.from(alertDeliveries)
		.leftJoin(alertChannels, and(eq(alertChannels.id, alertDeliveries.channel_id), eq(alertChannels.org_id, orgId)))
		.leftJoin(alerts, and(eq(alerts.id, alertDeliveries.alert_id), eq(alerts.org_id, orgId)))
		.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
		.leftJoin(projectEnvironments, eq(projectEnvironments.id, alerts.environment_id))
		.where(and(eq(alertDeliveries.org_id, orgId), eq(alertDeliveries.id, id)))
		.limit(1);
	if (!row) return null;
	const tries = await getServiceDb()
		.select({
			attempt: alertDeliveryAttempts.attempt,
			outcome: alertDeliveryAttempts.outcome,
			statusCode: alertDeliveryAttempts.status_code,
			latencyMs: alertDeliveryAttempts.latency_ms,
			error: alertDeliveryAttempts.error,
			at: alertDeliveryAttempts.created_at,
			request: alertDeliveryAttempts.request_excerpt,
		})
		.from(alertDeliveryAttempts)
		.where(and(eq(alertDeliveryAttempts.org_id, orgId), eq(alertDeliveryAttempts.delivery_id, id)))
		.orderBy(asc(alertDeliveryAttempts.attempt))
		.limit(20);
	return {
		id: row.id,
		eventKey: row.eventKey,
		title: row.context.title,
		status: row.status,
		attempts: row.attempts,
		maxAttempts: row.maxAttempts,
		lastError: row.lastError,
		createdAt: row.createdAt.toISOString(),
		sentAt: row.sentAt?.toISOString() ?? null,
		nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
		channel:
			row.channelId && row.channelName && row.channelType
				? { id: row.channelId, name: row.channelName, type: row.channelType }
				: null,
		alert:
			row.alertId && row.signal
				? { id: row.alertId, signal: row.signal, projectName: row.projectName, environmentName: row.environmentName }
				: null,
		tries: tries.map(({ request: _request, ...t }) => ({ ...t, at: t.at.toISOString() })),
		request: tries.at(-1)?.request ?? null,
	};
}
