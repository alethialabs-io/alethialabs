// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's two detail reads (alerts final design §4: `?alert=` and `?delivery=`): one alert
// with every message it caused, and one delivery with its destination and its alert. Service
// connection under an explicit org predicate on EVERY table read: the caller has authorized
// `view_alerts`, and a join on an id alone would let another org's destination name leak in.

import "server-only";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	alertChannels,
	alertDeliveries,
	alertDeliveryAttempts,
	alertRules,
	alerts,
	environmentDrift,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import type { AlertChannelType, AlertDeliveryStatus } from "@/lib/db/schema/enums";
import type { DriftDetail } from "@/types/jsonb.types";
import { JOB_FAILURE_KEYS } from "@/lib/alerts/catalog";
import { DESTINATION_FAILING_KEY } from "@/lib/alerts/signals";
import { DRIFT_KEY } from "@/lib/alerts/drift-alerts";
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

/**
 * Where a person goes from an alert to fix it (alerts final design §4, the fix box), read from what
 * the alert names. Only what exists: a drift alert plans the environment back to its design, a job
 * signal opens its job, a waiting approval opens its review, a cluster signal its cluster, and a
 * failing destination its own settings. Nothing is offered that the console cannot do.
 */
export type AlertFix =
	| {
			kind: "drift";
			projectId: string;
			environmentId: string;
			/** The environment's latest scan: when it ran and the resources that no longer match. */
			scannedAt: string;
			details: DriftDetail[];
	  }
	| { kind: "job"; jobId: string }
	| { kind: "approval"; param: "selected" | "change"; id: string }
	| { kind: "cluster"; clusterId: string }
	| { kind: "destination"; channelId: string };

/** One alert, the rule that raised it, every message it caused, and where to fix it. */
export interface AlertDetail {
	alert: OpenAlertRow;
	rule: { id: string; name: string } | null;
	messages: AlertMessage[];
	fix: AlertFix | null;
}

/** The job signals: their fix opens the job. */
const JOB_FIX_SIGNALS: ReadonlySet<string> = new Set([
	JOB_FAILURE_KEYS.DEPLOY,
	JOB_FAILURE_KEYS.DESTROY,
	JOB_FAILURE_KEYS.PLAN,
	"system.project.orphan_risk",
	"system.job.waiting_for_runner",
]);

/** The cluster signals: their fix opens the cluster. */
const CLUSTER_FIX_SIGNALS: ReadonlySet<string> = new Set([
	"system.project.cluster_unreachable",
	"system.project.cluster_missing",
]);

/** The part after `<prefix>:` of a subject key, or null when the key has another prefix. */
function subjectId(subjectKey: string, prefix: string): string | null {
	return subjectKey.startsWith(`${prefix}:`) ? subjectKey.slice(prefix.length + 1) || null : null;
}

/** What an alert's context names that its fix can open: its job and its cluster. */
export interface AlertFixContext {
	jobId: string | null;
	clusterId: string | null;
}

/** An environment's latest drift scan, as the drift fix lists it. */
export interface AlertDriftScan {
	scannedAt: Date;
	details: DriftDetail[] | null;
}

/** The environment an infrastructure drift alert names (`env:<id>`), or null for any other alert. */
export function driftEnvironmentOf(alert: Pick<OpenAlertRow, "signal" | "subjectKey" | "projectId">): string | null {
	// Delivery drift (`delivery:<env>`) is an ArgoCD sync, not a plan, so it has no drift fix.
	if (alert.signal !== DRIFT_KEY || !alert.projectId) return null;
	return subjectId(alert.subjectKey, "env");
}

/**
 * Where an alert is fixed, from its signal, its subject, what its context names and (for a drift
 * alert) its environment's latest scan. Pure, so each signal's answer is pinned by a unit test.
 */
export function alertFixFrom(
	alert: Pick<OpenAlertRow, "signal" | "subjectKey" | "projectId" | "lastAt">,
	ctx: AlertFixContext,
	scan: AlertDriftScan | null,
): AlertFix | null {
	const environmentId = driftEnvironmentOf(alert);
	if (environmentId && alert.projectId) {
		return {
			kind: "drift",
			projectId: alert.projectId,
			environmentId,
			scannedAt: (scan?.scannedAt ?? new Date(alert.lastAt)).toISOString(),
			details: scan?.details ?? [],
		};
	}
	if (alert.signal === DRIFT_KEY) return null;
	if (JOB_FIX_SIGNALS.has(alert.signal) && ctx.jobId) return { kind: "job", jobId: ctx.jobId };
	if (CLUSTER_FIX_SIGNALS.has(alert.signal) && ctx.clusterId) return { kind: "cluster", clusterId: ctx.clusterId };
	const approvalId = subjectId(alert.subjectKey, "approval");
	if (approvalId) return { kind: "approval", param: "selected", id: approvalId };
	const changeId = subjectId(alert.subjectKey, "access_change");
	if (changeId) return { kind: "approval", param: "change", id: changeId };
	if (alert.signal === DESTINATION_FAILING_KEY) {
		const channelId = subjectId(alert.subjectKey, "channel");
		if (channelId) return { kind: "destination", channelId };
	}
	return null;
}

/** Where alert `alert` of org `orgId` is fixed: reads its context and, for drift, its scan. */
async function queryAlertFix(orgId: string, alert: OpenAlertRow): Promise<AlertFix | null> {
	const [ctx] = await getServiceDb()
		.select({
			jobId: sql<string | null>`${alerts.context}->>'job_id'`,
			clusterId: sql<string | null>`${alerts.context}->>'cluster_id'`,
		})
		.from(alerts)
		.where(and(eq(alerts.org_id, orgId), eq(alerts.id, alert.id)))
		.limit(1);
	if (!ctx) return null;
	const environmentId = driftEnvironmentOf(alert);
	let scan: AlertDriftScan | null = null;
	if (environmentId && alert.projectId) {
		const [row] = await getServiceDb()
			.select({ scannedAt: environmentDrift.scanned_at, details: environmentDrift.details })
			.from(environmentDrift)
			.innerJoin(projects, and(eq(projects.id, environmentDrift.project_id), eq(projects.org_id, orgId)))
			.where(and(eq(environmentDrift.project_id, alert.projectId), eq(environmentDrift.environment_id, environmentId)))
			.limit(1);
		scan = row ?? null;
	}
	return alertFixFrom(alert, ctx, scan);
}

/** The most messages the detail lists; an alert that sent more is summarised by its newest. */
const MESSAGE_CAP = 50;

/** Alert `id` of org `orgId` with its rule and messages, or null when the org has no such alert. */
export async function queryAlertDetail(orgId: string, id: string): Promise<AlertDetail | null> {
	const alert = await queryOpenAlert(orgId, id);
	if (!alert) return null;
	const db = getServiceDb();
	const [[rule], messages, fix] = await Promise.all([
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
		queryAlertFix(orgId, alert),
	]);
	return {
		alert,
		rule: rule ?? null,
		fix,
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
