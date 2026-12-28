// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the routing map ("How you get told") needs beyond the rules and destinations the page already
// reads: how many alerts are open per signal (a signal node says "Open", a collapsed group "N open"),
// which destinations are failing right now (the built-in Destination failing alert, open, with
// its subject `channel:<id>`), and which rules are sending too much (the built-in Rule sending too
// much alert, subject `rule:<id>`). All are aggregated in the database, scoped to the org.

import "server-only";
import { and, asc, count, eq, min, ne } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { alerts, projectEnvironments, projects } from "@/lib/db/schema";
import type { EnvironmentStage } from "@/lib/db/schema/enums";
import { DESTINATION_FAILING_KEY, RULE_NOISY_KEY } from "@/lib/alerts/signals";

/** The map's live facts. */
export interface AlertsRouting {
	/** Unresolved alerts per signal key; a signal absent has none. */
	openBySignal: { signal: string; open: number }[];
	/** Destinations whose Destination failing alert is unresolved, with when it opened. */
	failing: { channelId: string; since: string }[];
	/** Rules whose Rule sending too much alert is unresolved. */
	noisyRuleIds: string[];
}

/** The subject prefix of a destination's condition (lib/alerts/builtin.ts `destinationSubject`). */
const CHANNEL_SUBJECT = "channel:";
/** The subject prefix of a rule's condition (lib/alerts/rule-stats.ts `ruleSubject`). */
const RULE_SUBJECT = "rule:";

/** Reads org `orgId`'s routing facts. */
export async function queryAlertsRouting(orgId: string): Promise<AlertsRouting> {
	const db = getServiceDb();
	const unresolved = and(eq(alerts.org_id, orgId), ne(alerts.status, "resolved"));
	const [bySignal, failing, noisy] = await Promise.all([
		db.select({ signal: alerts.signal, open: count() }).from(alerts).where(unresolved).groupBy(alerts.signal),
		db
			.select({ subject: alerts.subject_key, since: min(alerts.first_at) })
			.from(alerts)
			.where(and(unresolved, eq(alerts.signal, DESTINATION_FAILING_KEY)))
			.groupBy(alerts.subject_key),
		db
			.selectDistinct({ subject: alerts.subject_key })
			.from(alerts)
			.where(and(unresolved, eq(alerts.signal, RULE_NOISY_KEY))),
	]);
	return {
		openBySignal: bySignal,
		failing: failing.flatMap((r) =>
			r.subject.startsWith(CHANNEL_SUBJECT) && r.since
				? [{ channelId: r.subject.slice(CHANNEL_SUBJECT.length), since: r.since.toISOString() }]
				: [],
		),
		noisyRuleIds: noisy.flatMap((r) =>
			r.subject.startsWith(RULE_SUBJECT) ? [r.subject.slice(RULE_SUBJECT.length)] : [],
		),
	};
}

/** One environment a rule can be scoped to, named "project / environment". */
export interface AlertEnvironmentOption {
	value: string;
	label: string;
	projectId: string;
	production: boolean;
}

/** The org's environments, for a rule's "Choose…" scope, ordered by project then environment. */
export async function queryAlertEnvironments(orgId: string): Promise<AlertEnvironmentOption[]> {
	const rows = await getServiceDb()
		.select({
			id: projectEnvironments.id,
			name: projectEnvironments.name,
			stage: projectEnvironments.stage,
			projectId: projects.id,
			project: projects.project_name,
		})
		.from(projectEnvironments)
		.innerJoin(projects, eq(projects.id, projectEnvironments.project_id))
		.where(eq(projects.org_id, orgId))
		.orderBy(asc(projects.project_name), asc(projectEnvironments.name));
	return rows.map((r) => ({
		value: r.id,
		label: `${r.project} / ${r.name}`,
		projectId: r.projectId,
		production: isProduction(r.stage),
	}));
}

/** Whether an environment stage is production, as a rule's `stages: ["production"]` reads it. */
function isProduction(stage: EnvironmentStage): boolean {
	return stage === "production";
}
