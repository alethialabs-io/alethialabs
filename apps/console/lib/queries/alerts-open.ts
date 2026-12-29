// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's "Open now" read model (alerts final design §3, P2-1): the org's unresolved
// alerts, latest activity first, and — behind a disclosure — the ones resolved in the last 7 days.
// Each row carries who acted on it and who was told: the latest delivery to each destination of the
// alert, so the row can say "Ops webhook · missed" without a second read per row.
//
// Keyset-paged on `last_at` (lib/queries/keyset.ts) like every console list; no counts. Service
// connection under an explicit org predicate: the caller has already authorized `view_alerts`.

import "server-only";
import { and, count, eq, gte, ilike, inArray, or, type SQL, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	alertChannels,
	alertDeliveries,
	alerts,
	environmentDrift,
	projectEnvironments,
	projects,
	runners,
	user,
} from "@/lib/db/schema";
import type { AlertChannelType, AlertSeverity, AlertStatus } from "@/lib/db/schema/enums";
import {
	type KeysetListPage,
	type KeysetPageRequest,
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetSortKey,
} from "./keyset";
import { asOptions, type FacetOption, orderedOptions } from "./facets";
import { JOB_FAILURE_KEYS } from "@/lib/alerts/catalog";
import { DRIFT_KEY } from "@/lib/alerts/drift-alerts";
import { RUNNER_OFFLINE_KEY } from "@/lib/alerts/runner-alerts";

/** How far back the resolved disclosure reaches. */
export const RESOLVED_WINDOW_DAYS = 7;

/** One destination an alert was sent to, as its latest delivery there ended. */
export interface AlertTold {
	channelId: string;
	name: string;
	type: AlertChannelType;
	/** `sent`, still trying (`pending`), or given up (`dead`). */
	outcome: "sent" | "pending" | "failed";
	at: string;
	deliveryId: string;
}

/**
 * What one alert is about, beside its signal's name (alerts final design, row and header: "Deploy
 * failed · Job 7f3c1e2a", "Drift detected · 3 resources changed"). Structured, so the page words it
 * in the reader's language; null when the alert names nothing more than its signal and its place.
 */
export type AlertSubject =
	| { kind: "job"; id: string }
	| { kind: "resources"; n: number }
	| { kind: "apps" }
	| { kind: "runner"; name: string };

/** One alert as the Open now list renders it. */
export interface OpenAlertRow {
	id: string;
	signal: string;
	title: string;
	severity: AlertSeverity;
	status: AlertStatus;
	subjectKey: string;
	summary: string | null;
	events: number;
	firstAt: string;
	lastAt: string;
	projectId: string | null;
	projectName: string | null;
	environmentId: string | null;
	environmentName: string | null;
	acknowledgedBy: string | null;
	acknowledgedAt: string | null;
	snoozedUntil: string | null;
	resolvedAt: string | null;
	resolvedReason: string | null;
	/** True when the alert was found already true as its rule was turned on (lib/alerts/catch-up.ts). */
	caughtUp: boolean;
	/** What it is about, beside its signal's name; see {@link AlertSubject}. */
	subject: AlertSubject | null;
	told: AlertTold[];
}

/** Which alerts a page of the list reads. */
export interface OpenAlertsFilter {
	/** `open`: every unresolved alert. `resolved`: the ones resolved in the last 7 days. */
	view: "open" | "resolved";
	search?: string;
	severity?: AlertSeverity[];
	project?: string[];
	signal?: string[];
}

/** The facets of a view, counted over the view's whole universe (first page only). */
export interface OpenAlertFacets {
	severity: FacetOption[];
	project: FacetOption[];
	signal: FacetOption[];
}

/** The severities, loudest first, in the order the facet lists them. */
const SEVERITY_ORDER: AlertSeverity[] = ["critical", "warning", "info"];

/** The unresolved statuses, in the order the page groups them. */
const UNRESOLVED: AlertStatus[] = ["open", "acknowledged", "snoozed"];

/** ISO, or null. */
function iso(d: Date | null): string | null {
	return d ? d.toISOString() : null;
}

/** The latest delivery per destination of each alert in `ids`, keyed by alert id. */
async function toldFor(orgId: string, ids: string[]): Promise<Map<string, AlertTold[]>> {
	const out = new Map<string, AlertTold[]>();
	if (ids.length === 0) return out;
	const rows = await getServiceDb()
		.selectDistinctOn([alertDeliveries.alert_id, alertDeliveries.channel_id], {
			alertId: alertDeliveries.alert_id,
			channelId: alertChannels.id,
			name: alertChannels.name,
			type: alertChannels.type,
			status: alertDeliveries.status,
			at: alertDeliveries.created_at,
			deliveryId: alertDeliveries.id,
		})
		.from(alertDeliveries)
		.innerJoin(alertChannels, and(eq(alertChannels.id, alertDeliveries.channel_id), eq(alertChannels.org_id, orgId)))
		.where(and(eq(alertDeliveries.org_id, orgId), inArray(alertDeliveries.alert_id, ids)))
		.orderBy(alertDeliveries.alert_id, alertDeliveries.channel_id, sql`${alertDeliveries.created_at} desc`);
	for (const r of rows) {
		if (!r.alertId) continue;
		const list = out.get(r.alertId) ?? [];
		list.push({
			channelId: r.channelId,
			name: r.name,
			type: r.type,
			outcome: r.status === "sent" ? "sent" : r.status === "dead" ? "failed" : "pending",
			at: r.at.toISOString(),
			deliveryId: r.deliveryId,
		});
		out.set(r.alertId, list);
	}
	return out;
}

/** The view's scope over `alerts`: the org and the status window. Facets count over this alone. */
function viewScope(orgId: string, view: OpenAlertsFilter["view"]): SQL | undefined {
	return and(
		eq(alerts.org_id, orgId),
		view === "open"
			? inArray(alerts.status, UNRESOLVED)
			: and(
					eq(alerts.status, "resolved"),
					gte(alerts.resolved_at, sql`now() - make_interval(days => ${RESOLVED_WINDOW_DAYS})`),
				),
	);
}

/** The filter's predicates over `alerts` (the scope and the cursor are added by the caller). */
function filterWhere(filter: OpenAlertsFilter): (SQL | undefined)[] {
	const term = filter.search?.trim();
	const like = term ? `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
	return [
		filter.severity?.length ? inArray(alerts.severity, filter.severity) : undefined,
		filter.project?.length ? inArray(alerts.project_id, filter.project) : undefined,
		filter.signal?.length ? inArray(alerts.signal, filter.signal) : undefined,
		like
			? or(
					ilike(alerts.title, like),
					ilike(alerts.subject_key, like),
					ilike(projects.project_name, like),
					ilike(projectEnvironments.name, like),
					sql`${alerts.context}->>'summary' ilike ${like}`,
				)
			: undefined,
	];
}

/**
 * The environment's latest drift scan, for an infrastructure drift alert (its subject is
 * `env:<environment id>`, lib/alerts/drift-alerts.ts). One row per environment: the table is unique
 * on (project, environment), and an alert names one of each.
 */
function subjectDriftJoin(): SQL | undefined {
	return and(
		eq(alerts.signal, DRIFT_KEY),
		eq(environmentDrift.environment_id, alerts.environment_id),
		eq(environmentDrift.project_id, alerts.project_id),
	);
}

/** The runner a Runner offline alert names (its subject is `runner:<runner id>`), in this org only. */
function subjectRunnerJoin(orgId: string): SQL | undefined {
	return and(
		eq(alerts.signal, RUNNER_OFFLINE_KEY),
		eq(runners.org_id, orgId),
		sql`${alerts.subject_key} = 'runner:' || ${runners.id}::text`,
	);
}

/** The columns of one row of the list (and of one alert's detail). */
const ROW_COLUMNS = {
	id: alerts.id,
	signal: alerts.signal,
	title: alerts.title,
	severity: alerts.severity,
	status: alerts.status,
	subject_key: alerts.subject_key,
	summary: sql<string | null>`${alerts.context}->>'summary'`,
	events: alerts.events,
	first_at: alerts.first_at,
	last_at: alerts.last_at,
	project_id: alerts.project_id,
	project_name: projects.project_name,
	environment_id: alerts.environment_id,
	environment_name: projectEnvironments.name,
	// A join, not a correlated `sql` subquery: drizzle renders a raw subquery's columns
	// unqualified, which reads right only while no two tables share a column name.
	acknowledged_by: user.name,
	acknowledged_at: alerts.acknowledged_at,
	snoozed_until: alerts.snoozed_until,
	resolved_at: alerts.resolved_at,
	resolved_reason: alerts.resolved_reason,
	caught_up: sql<boolean>`coalesce((${alerts.context}->>'caught_up')::boolean, false)`,
	// What the alert is about (AlertSubject): the job a job signal names, how many resources the
	// environment's latest drift scan found, and the runner a runner signal names.
	job_id: sql<string | null>`${alerts.context}->>'job_id'`,
	drifted: environmentDrift.drifted,
	runner_name: runners.name,
};

/** A row as {@link ROW_COLUMNS} selects it. */
interface SelectedRow {
	id: string;
	signal: string;
	title: string;
	severity: AlertSeverity;
	status: AlertStatus;
	subject_key: string;
	summary: string | null;
	events: number;
	first_at: Date;
	last_at: Date;
	project_id: string | null;
	project_name: string | null;
	environment_id: string | null;
	environment_name: string | null;
	acknowledged_by: string | null;
	acknowledged_at: Date | null;
	snoozed_until: Date | null;
	resolved_at: Date | null;
	resolved_reason: OpenAlertRow["resolvedReason"];
	caught_up: boolean;
	job_id: string | null;
	drifted: number | null;
	runner_name: string | null;
}

/** The job signals: each names the job it is about. */
const JOB_SIGNALS: ReadonlySet<string> = new Set([
	JOB_FAILURE_KEYS.DEPLOY,
	JOB_FAILURE_KEYS.DESTROY,
	JOB_FAILURE_KEYS.PLAN,
	"system.project.orphan_risk",
	"system.job.waiting_for_runner",
]);

/** What a selected row is about (see {@link AlertSubject}), or null when it names nothing more. */
export function alertSubjectOf(r: Pick<SelectedRow, "signal" | "subject_key" | "job_id" | "drifted" | "runner_name">): AlertSubject | null {
	if (JOB_SIGNALS.has(r.signal) && r.job_id) return { kind: "job", id: r.job_id };
	if (r.signal === DRIFT_KEY) {
		if (r.subject_key.startsWith("delivery:")) return { kind: "apps" };
		return r.drifted !== null && r.drifted > 0 ? { kind: "resources", n: r.drifted } : null;
	}
	if (r.signal === RUNNER_OFFLINE_KEY && r.runner_name) return { kind: "runner", name: r.runner_name };
	return null;
}

/** A selected row with who was told, as the page reads it. */
function toOpenAlertRow(r: SelectedRow, told: OpenAlertRow["told"]): OpenAlertRow {
	return {
		id: r.id,
		signal: r.signal,
		title: r.title,
		severity: r.severity,
		status: r.status,
		subjectKey: r.subject_key,
		summary: r.summary,
		events: r.events,
		firstAt: r.first_at.toISOString(),
		lastAt: r.last_at.toISOString(),
		projectId: r.project_id,
		projectName: r.project_name,
		environmentId: r.environment_id,
		environmentName: r.environment_name,
		acknowledgedBy: r.acknowledged_by,
		acknowledgedAt: iso(r.acknowledged_at),
		snoozedUntil: iso(r.snoozed_until),
		resolvedAt: iso(r.resolved_at),
		resolvedReason: r.resolved_reason,
		caughtUp: r.caught_up,
		subject: alertSubjectOf(r),
		told,
	};
}

/** Alert `id` of org `orgId` as a row of the list, or null when the org has no such alert. */
export async function queryOpenAlert(orgId: string, id: string): Promise<OpenAlertRow | null> {
	const [row] = await getServiceDb()
		.select(ROW_COLUMNS)
		.from(alerts)
		.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
		.leftJoin(projectEnvironments, eq(projectEnvironments.id, alerts.environment_id))
		.leftJoin(user, eq(user.id, alerts.acknowledged_by))
		.leftJoin(environmentDrift, subjectDriftJoin())
		.leftJoin(runners, subjectRunnerJoin(orgId))
		.where(and(eq(alerts.org_id, orgId), eq(alerts.id, id)))
		.limit(1);
	if (!row) return null;
	const told = await toldFor(orgId, [row.id]);
	return toOpenAlertRow(row, told.get(row.id) ?? []);
}

/**
 * One keyset page of org `orgId`'s alerts for `filter`, latest activity first, each with who was
 * told. `universeEmpty` says whether the org has ever had an alert, so the page can tell "Nothing is
 * watching yet" from "Nothing is wrong right now".
 */
export async function queryOpenAlertsPage(
	orgId: string,
	filter: OpenAlertsFilter,
	page: KeysetPageRequest,
): Promise<KeysetListPage<OpenAlertRow, OpenAlertFacets>> {
	const db = getServiceDb();
	const sortKey = keysetSortKey(alerts.last_at);
	const fetched = await db
		.select(ROW_COLUMNS)
		.from(alerts)
		.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
		.leftJoin(projectEnvironments, eq(projectEnvironments.id, alerts.environment_id))
		.leftJoin(user, eq(user.id, alerts.acknowledged_by))
		.leftJoin(environmentDrift, subjectDriftJoin())
		.leftJoin(runners, subjectRunnerJoin(orgId))
		.where(and(viewScope(orgId, filter.view), ...filterWhere(filter), keysetAfter(sortKey, alerts.id, page.cursor)))
		.orderBy(...keysetOrderBy(sortKey, alerts.id))
		.limit(keysetFetchLimit(page.limit));
	const cut = keysetPage(fetched, page.limit, (r) => ({ at: r.last_at, id: r.id }));
	const told = await toldFor(
		orgId,
		cut.rows.map((r) => r.id),
	);
	// FACETS and the universe: the view's scope only, aggregated in the database, first page only.
	let facets: OpenAlertFacets | null = null;
	let universeEmpty: boolean | null = null;
	if (!page.cursor) {
		const scope = viewScope(orgId, filter.view);
		const [bySeverity, byProject, bySignal, [anyAlert]] = await Promise.all([
			db.select({ v: alerts.severity, n: count() }).from(alerts).where(scope).groupBy(alerts.severity),
			db
				.select({ v: alerts.project_id, label: projects.project_name, n: count() })
				.from(alerts)
				.leftJoin(projects, and(eq(projects.id, alerts.project_id), eq(projects.org_id, orgId)))
				.where(scope)
				.groupBy(alerts.project_id, projects.project_name),
			db.select({ v: alerts.signal, n: count() }).from(alerts).where(scope).groupBy(alerts.signal),
			db.select({ id: alerts.id }).from(alerts).where(eq(alerts.org_id, orgId)).limit(1),
		]);
		const projectLabels = new Map(byProject.flatMap((r) => (r.v ? [[r.v, r.label] as const] : [])));
		facets = {
			severity: orderedOptions(new Map(bySeverity.map((r) => [r.v, r.n])), SEVERITY_ORDER).filter((o) => o.count > 0),
			project: asOptions(
				new Map(byProject.flatMap((r) => (r.v ? [[r.v, r.n] as const] : []))),
				(v) => projectLabels.get(v) ?? null,
			),
			signal: asOptions(new Map(bySignal.map((r) => [r.v, r.n]))),
		};
		universeEmpty = !anyAlert;
	}
	return {
		rows: cut.rows.map((r) => toOpenAlertRow(r, told.get(r.id) ?? [])),
		nextCursor: cut.nextCursor,
		facets,
		universeEmpty,
	};
}
