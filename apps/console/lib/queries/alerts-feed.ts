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
import { and, count, desc, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { alerts, projectEnvironments, projects } from "@/lib/db/schema";
import type { AlertSeverity } from "@/lib/db/schema/enums";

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
				project_name: projects.name,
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
