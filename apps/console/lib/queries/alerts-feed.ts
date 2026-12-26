// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The in-app destination's read model (alerts SPEC §8 P1-4): the open alerts of an org, as the
// sidebar bell shows them. Every alert row is in-app by construction — the alerts table IS the
// in-app destination — so the bell needs no delivery of its own: it reads the alerts that are open
// (not acknowledged, not snoozed, not resolved), newest activity first. A notice never has a row
// (lib/alerts/signals.ts), so it never reaches the bell.
//
// Bounded, not paged: the bell shows the latest {@link ALERTS_FEED_MAX} and says how many are open
// in all; the full list is the Alerts page's keyset read.

import "server-only";
import { and, count, desc, eq, inArray, type SQL } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { alerts, projectEnvironments, projects } from "@/lib/db/schema";
import type { AlertSeverity, AlertStatus } from "@/lib/db/schema/enums";
import {
	type KeysetPageRequest,
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetSortKey,
} from "./keyset";

/** The most open alerts the bell shows. */
export const ALERTS_FEED_MAX = 20;

/** One open alert as the bell renders it. */
export interface AlertFeedItem {
	id: string;
	signal: string;
	title: string;
	severity: AlertSeverity;
	/** How many events this alert has counted since it opened. */
	events: number;
	/** ISO time of its latest event. */
	lastAt: string;
	projectName: string | null;
	environmentName: string | null;
}

/** The bell's read: the latest open alerts and how many are open in all. */
export interface AlertsFeed {
	items: AlertFeedItem[];
	openCount: number;
}

/**
 * The open alerts of org `orgId`, newest activity first, capped at {@link ALERTS_FEED_MAX}, with the
 * org's total open count. Service connection under an explicit org predicate: the caller has already
 * authorized `view_alerts` on that org.
 */
export async function queryAlertsFeed(orgId: string): Promise<AlertsFeed> {
	const db = getServiceDb();
	const open = and(eq(alerts.org_id, orgId), eq(alerts.status, "open"));
	const [rows, [total]] = await Promise.all([
		db
			.select({
				id: alerts.id,
				signal: alerts.signal,
				title: alerts.title,
				severity: alerts.severity,
				events: alerts.events,
				last_at: alerts.last_at,
				project_name: projects.project_name,
				environment_name: projectEnvironments.name,
			})
			.from(alerts)
			.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
			.leftJoin(projectEnvironments, eq(projectEnvironments.id, alerts.environment_id))
			.where(open)
			.orderBy(desc(alerts.last_at), desc(alerts.id))
			.limit(ALERTS_FEED_MAX),
		db.select({ n: count() }).from(alerts).where(open),
	]);
	return {
		items: rows.map((r) => ({
			id: r.id,
			signal: r.signal,
			title: r.title,
			severity: r.severity,
			events: r.events,
			lastAt: r.last_at.toISOString(),
			projectName: r.project_name,
			environmentName: r.environment_name,
		})),
		openCount: Number(total?.n ?? 0),
	};
}

/** One alert as an agent or the CLI reads it: the bell's fields plus where it stands. */
export interface AlertRecord extends AlertFeedItem {
	status: AlertStatus;
	subjectKey: string;
	projectId: string | null;
	environmentId: string | null;
	firstAt: string;
	acknowledgedAt: string | null;
	snoozedUntil: string | null;
	resolvedAt: string | null;
	resolvedReason: string | null;
	summary: string | null;
}

/** The columns an {@link AlertRecord} is read from. */
const RECORD_COLUMNS = {
	id: alerts.id,
	signal: alerts.signal,
	title: alerts.title,
	severity: alerts.severity,
	status: alerts.status,
	subject_key: alerts.subject_key,
	events: alerts.events,
	first_at: alerts.first_at,
	last_at: alerts.last_at,
	acknowledged_at: alerts.acknowledged_at,
	snoozed_until: alerts.snoozed_until,
	resolved_at: alerts.resolved_at,
	resolved_reason: alerts.resolved_reason,
	context: alerts.context,
	project_id: alerts.project_id,
	environment_id: alerts.environment_id,
	project_name: projects.project_name,
	environment_name: projectEnvironments.name,
};

/** An ISO instant, or null. */
function iso(d: Date | null): string | null {
	return d ? d.toISOString() : null;
}

/** A selected row as an {@link AlertRecord}. */
function toRecord(r: {
	id: string;
	signal: string;
	title: string;
	severity: AlertSeverity;
	status: AlertStatus;
	subject_key: string;
	events: number;
	first_at: Date;
	last_at: Date;
	acknowledged_at: Date | null;
	snoozed_until: Date | null;
	resolved_at: Date | null;
	resolved_reason: string | null;
	context: { summary?: string } | null;
	project_id: string | null;
	environment_id: string | null;
	project_name: string | null;
	environment_name: string | null;
}): AlertRecord {
	return {
		id: r.id,
		signal: r.signal,
		title: r.title,
		severity: r.severity,
		status: r.status,
		subjectKey: r.subject_key,
		events: r.events,
		firstAt: r.first_at.toISOString(),
		lastAt: r.last_at.toISOString(),
		acknowledgedAt: iso(r.acknowledged_at),
		snoozedUntil: iso(r.snoozed_until),
		resolvedAt: iso(r.resolved_at),
		resolvedReason: r.resolved_reason,
		summary: r.context?.summary ?? null,
		projectId: r.project_id,
		environmentId: r.environment_id,
		projectName: r.project_name,
		environmentName: r.environment_name,
	};
}

/** What a page of alerts is narrowed to. Absent or empty = every value. */
export interface AlertsPageFilter {
	status?: AlertStatus[];
	projectId?: string;
	environmentId?: string;
}

/**
 * One keyset page of org `orgId`'s alerts, latest activity first, narrowed by `filter`. Service
 * connection under an explicit org predicate: the caller has already authorized `view_alerts`.
 */
export async function queryAlertsPage(
	orgId: string,
	filter: AlertsPageFilter,
	page: KeysetPageRequest,
): Promise<{ rows: AlertRecord[]; nextCursor: string | null }> {
	const sortKey = keysetSortKey(alerts.last_at);
	const where: (SQL | undefined)[] = [
		eq(alerts.org_id, orgId),
		filter.status?.length ? inArray(alerts.status, filter.status) : undefined,
		filter.projectId ? eq(alerts.project_id, filter.projectId) : undefined,
		filter.environmentId ? eq(alerts.environment_id, filter.environmentId) : undefined,
		keysetAfter(sortKey, alerts.id, page.cursor),
	];
	const fetched = await getServiceDb()
		.select(RECORD_COLUMNS)
		.from(alerts)
		.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
		.leftJoin(projectEnvironments, eq(projectEnvironments.id, alerts.environment_id))
		.where(and(...where))
		.orderBy(...keysetOrderBy(sortKey, alerts.id))
		.limit(keysetFetchLimit(page.limit));
	const cut = keysetPage(fetched, page.limit, (r) => ({ at: r.last_at, id: r.id }));
	return { rows: cut.rows.map(toRecord), nextCursor: cut.nextCursor };
}

/** Alert `id` of org `orgId`, or null when the org has no such alert. */
export async function readAlert(orgId: string, id: string): Promise<AlertRecord | null> {
	const [row] = await getServiceDb()
		.select(RECORD_COLUMNS)
		.from(alerts)
		.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
		.leftJoin(projectEnvironments, eq(projectEnvironments.id, alerts.environment_id))
		.where(and(eq(alerts.org_id, orgId), eq(alerts.id, id)))
		.limit(1);
	return row ? toRecord(row) : null;
}

/**
 * One alert on the CLI wire (GET /api/cli/alerts/raised): snake_case, the subject as `subject`, the
 * summary included, and `console_path`, the page where a person acts on it.
 */
export function alertWire(a: AlertRecord, consolePath: string) {
	return {
		id: a.id,
		signal: a.signal,
		title: a.title,
		severity: a.severity,
		status: a.status,
		subject: a.subjectKey,
		events: a.events,
		project_id: a.projectId,
		project: a.projectName,
		environment_id: a.environmentId,
		environment: a.environmentName,
		first_at: a.firstAt,
		last_at: a.lastAt,
		acknowledged_at: a.acknowledgedAt,
		snoozed_until: a.snoozedUntil,
		resolved_at: a.resolvedAt,
		resolved_reason: a.resolvedReason,
		summary: a.summary,
		console_path: consolePath,
	};
}
