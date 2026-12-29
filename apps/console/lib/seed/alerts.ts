// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo org's alerting, as the Alerts page reads it (fidelity audit 2026-12-29: the seed carried
// two bare alerts and no destinations or rules). What is here is what "Turn on recommended" would
// have made (app/server/actions/alerts.ts) plus a team webhook, and the history those would have
// produced: the six recommended rules, routed to "Owners and admins" (an email destination to an
// audience, verified by construction) and the two production rules also to the webhook; deliveries
// per rule over the last days, so each rule has a volume; the webhook's last deliveries given up,
// with the built-in "Destination failing" alert they raise; one rule sending far above its usual
// rate, with the built-in "Rule is noisy" alert; and alerts open, acknowledged, snoozed and resolved.
//
// Every row is something the product writes itself; the seed only writes it without the events. The
// webhook's URL and signing secret are encrypted like any destination's (lib/alerts/destination-write.ts),
// so the seed needs the console's credential key, which every environment that runs it has.

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { JOB_FAILURE_KEYS } from "@/lib/alerts/catalog";
import { RECOMMENDED_RULES, OWNERS_AND_ADMINS_DESTINATION } from "@/lib/alerts/recommended";
import { builtinRuleKey } from "@/lib/alerts/lifecycle";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db";
import { alertChannels, alertDeliveries, alertRuleChannels, alertRules, alerts } from "@/lib/db/schema";
import type { AlertEventContext } from "@/types/jsonb.types";
import { DEMO, type EnvSpec, type ProjectSpec } from "./catalog";
import type { SeedCtx } from "./builders";

/** The projects and environments the seed made, as the alerts name them. */
export type SeededForAlerts = readonly { project: ProjectSpec; projectId: string; envs: readonly { env: EnvSpec; envId: string }[] }[];

/** The built-in rule's key, as lib/alerts/builtin.ts raises its problems under it. */
const PROBLEMS_RULE_KEY = builtinRuleKey("problems-with-alerting");

/** Seeds the demo org's destinations, rules, deliveries and alerts. */
export async function seedAlerts(ctx: SeedCtx, seeded: SeededForAlerts): Promise<void> {
	const { db, orgId, ownerId, id, now } = ctx;
	const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000);
	const rafael = id(`user:${DEMO.members[0].email}`);
	const envOf = (key: string, stage: string) => {
		const p = seeded.find((s) => s.project.key === key);
		const e = p?.envs.find((x) => x.env.stage === stage);
		return p && e ? { projectId: p.projectId, envId: e.envId } : null;
	};

	// ── Destinations ─────────────────────────────────────────────────────────────────────────────
	const owners = id("alert-channel:owners-and-admins");
	const webhook = id("alert-channel:platform-webhook");
	// A signing secret nobody holds: derived from the slug, so it never reads as a leaked key.
	const signingSecret = createHash("sha256").update(`demo-webhook::${ctx.slug}`).digest("hex");
	await db
		.insert(alertChannels)
		.values([
			{
				id: owners,
				org_id: orgId,
				type: "email",
				name: OWNERS_AND_ADMINS_DESTINATION,
				config: { audience: "owners_and_admins" },
				is_verified: true,
				last_verified_at: minsAgo(60 * 24 * 14),
				created_by: ownerId,
				created_at: minsAgo(60 * 24 * 14),
			},
			{
				id: webhook,
				org_id: orgId,
				type: "webhook",
				name: "Platform on-call webhook",
				config: { format: "standard" },
				secret: encryptSecret({ url: "https://hooks.acme.example/alethia", signingSecret }),
				is_verified: true,
				last_verified_at: minsAgo(60 * 24 * 9),
				created_by: rafael,
				created_at: minsAgo(60 * 24 * 9),
			},
		])
		.onConflictDoNothing();

	// ── Rules: the six recommended ones, as "Turn on recommended" makes them ──────────────────────
	const ruleId = (r: (typeof RECOMMENDED_RULES)[number]) => id(`alert-rule:${r.id}`);
	await db
		.insert(alertRules)
		.values(
			RECOMMENDED_RULES.map((r) => ({
				id: ruleId(r),
				org_id: orgId,
				name: r.name,
				description: r.description,
				event_patterns: r.event_patterns,
				match: r.match,
				severity: r.severity,
				created_by: ownerId,
				created_at: minsAgo(60 * 24 * 14),
			})),
		)
		.onConflictDoNothing();
	const byId = new Map(RECOMMENDED_RULES.map((r) => [r.id, ruleId(r)]));
	const rule = (rid: string): string => {
		const found = byId.get(rid);
		if (!found) throw new Error(`seed alerts: no recommended rule ${rid}`);
		return found;
	};
	// Production failures and production drift also page the team's webhook.
	await db
		.insert(alertRuleChannels)
		.values([
			...RECOMMENDED_RULES.map((r) => ({ rule_id: ruleId(r), channel_id: owners })),
			{ rule_id: rule("R1"), channel_id: webhook },
			{ rule_id: rule("R3"), channel_id: webhook },
		])
		.onConflictDoNothing();

	// ── Alerts ───────────────────────────────────────────────────────────────────────────────────
	type AlertRow = typeof alerts.$inferInsert;
	const rows: AlertRow[] = [];
	const ctxOf = (c: AlertEventContext): AlertEventContext => c;

	const drifted = envOf("data-platform", "production");
	if (drifted) {
		const title = "Drift on data-platform / production";
		rows.push({
			id: id("alert:drift"),
			org_id: orgId,
			rule_id: rule("R3"),
			rule_key: rule("R3"),
			signal: "system.project.drift",
			subject_key: `env:${drifted.envId}`,
			project_id: drifted.projectId,
			environment_id: drifted.envId,
			severity: "warning",
			status: "open",
			title,
			events: 3,
			first_at: minsAgo(60 * 18),
			last_at: minsAgo(30),
			last_notified_at: minsAgo(60 * 18),
			context: ctxOf({ title, summary: "2 resources changed outside Alethia.", severity: "warning", environment_id: drifted.envId, environment_stage: "production" }),
		});
	}

	// Acknowledged: a production request waiting on a person, which Rafael said he is on.
	const waiting = envOf("payments-api", "production");
	if (waiting) {
		const approvalId = id("approval:prod-read-replica");
		const title = "Approval waiting: payments-api / production";
		rows.push({
			id: id("alert:approval-waiting"),
			org_id: orgId,
			rule_id: rule("R2"),
			rule_key: rule("R2"),
			signal: "system.approval.waiting",
			subject_key: `approval:${approvalId}`,
			project_id: waiting.projectId,
			environment_id: waiting.envId,
			severity: "warning",
			status: "acknowledged",
			acknowledged_by: rafael,
			acknowledged_at: minsAgo(9),
			title,
			first_at: minsAgo(16),
			last_at: minsAgo(16),
			last_notified_at: minsAgo(16),
			context: ctxOf({ title, summary: "A deploy of the orders database's second reader is waiting for an approval.", severity: "warning", approval_id: approvalId, environment_stage: "production" }),
		});
	}

	// Snoozed: usage past 80% of what the plan includes, put off until tomorrow morning.
	{
		const title = "Usage at 80% of the plan";
		rows.push({
			id: id("alert:usage"),
			org_id: orgId,
			rule_id: rule("R6"),
			rule_key: rule("R6"),
			signal: "system.usage.threshold",
			subject_key: `org:${orgId}:80`,
			severity: "warning",
			status: "snoozed",
			snoozed_until: new Date(now.getTime() + 15 * 3_600_000),
			title,
			first_at: minsAgo(60 * 5),
			last_at: minsAgo(60 * 5),
			last_notified_at: minsAgo(60 * 5),
			context: ctxOf({ title, summary: "Runner minutes crossed 80% of what the plan includes this month.", severity: "warning" }),
		});
	}

	// Resolved: an earlier production deploy failure the next deploy cleared.
	const storefront = envOf("web-storefront", "production");
	if (storefront) {
		const title = "Deploy failed: web-storefront / production";
		rows.push({
			id: id("alert:deploy"),
			org_id: orgId,
			rule_id: rule("R1"),
			rule_key: rule("R1"),
			signal: JOB_FAILURE_KEYS.DEPLOY,
			subject_key: `env:${storefront.envId}`,
			project_id: storefront.projectId,
			environment_id: storefront.envId,
			severity: "critical",
			status: "resolved",
			title,
			first_at: minsAgo(60 * 76),
			last_at: minsAgo(60 * 76),
			last_notified_at: minsAgo(60 * 76),
			resolved_at: minsAgo(60 * 72),
			resolved_reason: "auto",
			context: ctxOf({ title, summary: "tofu apply exited 1; the next deploy succeeded.", severity: "critical", environment_id: storefront.envId, environment_stage: "production" }),
		});
	}

	// Built in: the webhook stopped answering, so its deliveries were given up.
	const lastError = "HTTP 503 from hooks.acme.example after 5 attempts";
	{
		const title = "Destination failing: Platform on-call webhook";
		rows.push({
			id: id("alert:destination-failing"),
			org_id: orgId,
			rule_key: PROBLEMS_RULE_KEY,
			signal: "system.alerts.destination_failing",
			subject_key: `channel:${webhook}`,
			severity: "critical",
			status: "open",
			title,
			first_at: minsAgo(60 * 17),
			last_at: minsAgo(40),
			last_notified_at: minsAgo(60 * 17),
			context: ctxOf({
				title,
				summary: `Alethia tried to deliver to Platform on-call webhook (Webhook) for about 30 minutes and gave up. Alerts routed only to it are reaching nobody. Last error: ${lastError}`,
				severity: "critical",
				resource_type: "alert_channel",
				resource_id: webhook,
				subject_key: `channel:${webhook}`,
			}),
		});
	}

	// Built in: "Waiting on a person" sent far more than its usual rate in the last hour.
	const noisyName = RECOMMENDED_RULES.find((r) => r.id === "R2")?.name ?? "Waiting on a person";
	const noisyLastHour = 14;
	{
		const title = `Rule is noisy: ${noisyName}`;
		rows.push({
			id: id("alert:rule-noisy"),
			org_id: orgId,
			rule_key: PROBLEMS_RULE_KEY,
			signal: "system.alerts.rule_noisy",
			subject_key: `rule:${rule("R2")}`,
			severity: "warning",
			status: "open",
			title,
			first_at: minsAgo(12),
			last_at: minsAgo(12),
			last_notified_at: minsAgo(12),
			context: ctxOf({
				title,
				summary: `${noisyName} sent ${noisyLastHour} messages in the last hour, against about 1 an hour over the last 7 days. Narrow what it matches, raise its severity floor, or route it to fewer destinations.`,
				severity: "warning",
				resource_type: "alert_rule",
				resource_id: rule("R2"),
				subject_key: `rule:${rule("R2")}`,
			}),
		});
	}
	for (const row of rows) await db.insert(alerts).values(row).onConflictDoNothing();

	// ── Deliveries: each rule's volume, the noisy hour, and the webhook's given-up sends ───────────
	type DeliveryRow = typeof alertDeliveries.$inferInsert;
	const deliveries: DeliveryRow[] = [];
	const sent = (key: string, ruleKey: string, channel: string, minutesAgo: number, alertId: string | null, title: string) => {
		deliveries.push({
			id: id(`alert-delivery:${key}`),
			org_id: orgId,
			rule_id: rule(ruleKey),
			channel_id: channel,
			alert_id: alertId,
			event_key: `demo:${key}`,
			context: { title },
			status: "sent",
			attempts: 1,
			created_at: minsAgo(minutesAgo),
			sent_at: minsAgo(minutesAgo),
		});
	};
	// About one "Waiting on a person" message a day over the week, then the noisy hour.
	for (let d = 1; d <= 6; d++) sent(`R2/day-${d}`, "R2", owners, d * 24 * 60 + 90, null, "Approval waiting");
	for (let i = 0; i < noisyLastHour; i++) sent(`R2/hour-${i}`, "R2", owners, 4 + i * 4, i === 3 ? id("alert:approval-waiting") : null, "Approval waiting");
	// Drift and usage: their alerts' own sends.
	sent("R3/drift", "R3", owners, 60 * 18, id("alert:drift"), "Drift on data-platform / production");
	sent("R6/usage", "R6", owners, 60 * 5, id("alert:usage"), "Usage at 80% of the plan");
	sent("R1/storefront", "R1", owners, 60 * 76, id("alert:deploy"), "Deploy failed: web-storefront / production");
	sent("R1/storefront-webhook", "R1", webhook, 60 * 76, id("alert:deploy"), "Deploy failed: web-storefront / production");
	// The webhook's send of the drift alert, retried and given up: the alert reached the webhook never.
	deliveries.push({
		id: id("alert-delivery:R3/drift-webhook"),
		org_id: orgId,
		rule_id: rule("R3"),
		channel_id: webhook,
		alert_id: id("alert:drift"),
		event_key: "demo:R3/drift-webhook",
		context: { title: "Drift on data-platform / production" },
		status: "dead",
		attempts: 5,
		max_attempts: 5,
		last_error: lastError,
		created_at: minsAgo(60 * 18),
	});
	for (const row of deliveries) await db.insert(alertDeliveries).values(row).onConflictDoNothing();
}

/** Deletes what `seedAlerts` wrote (rule links and deliveries go with their rules, channels and org). */
export async function teardownAlerts(db: Db, orgId: string): Promise<void> {
	await db.delete(alertDeliveries).where(eq(alertDeliveries.org_id, orgId));
	await db.delete(alerts).where(eq(alerts.org_id, orgId));
	await db.delete(alertRules).where(eq(alertRules.org_id, orgId)); // cascades alert_rule_channels
	await db.delete(alertChannels).where(eq(alertChannels.org_id, orgId));
}
