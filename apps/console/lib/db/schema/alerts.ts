// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerting (dataroom/spec/mvp/25-alerting-notifications.md). An alert_rule binds an event-key
// pattern (e.g. `authz.project.destroy.denied`, `authz.*.denied`, `system.deploy.failed`) —
// optionally narrowed by `match` — to one or more alert_channels; when a source emits
// an event, each matching rule produces one alert_delivery per bound channel. Event
// keys are TEXT (not a DB enum): the catalog is code-derived from the PDP registry
// (lib/alerts/catalog.ts) so adding an action/event never needs a migration. Deliveries
// are a durable ledger (retry + audit + the Activity view), not fire-and-forget.
// Org-scoped; the PDP (`alert` resource) authorizes mutations in the server actions.

import { sql } from "drizzle-orm";
import {
	boolean,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type {
	AlertChannelConfig,
	AlertChannelRetiredReason,
	AlertDeliveryAttemptOutcome,
	AlertEventContext,
	AlertResolvedReason,
	AlertRuleMatch,
	EncryptedSecret,
} from "@/types/jsonb.types";
import { alertChannelType, alertDeliveryStatus, alertSeverity, alertStatus } from "./enums";

// A delivery destination. The sensitive material (a destination URL, the webhook signing
// secrets, a routing key) is AEAD-encrypted into `secret` (lib/crypto/secrets.ts);
// non-secret settings (email recipients) live in `config`.
//
// `retired_reason` is set when Alethia switched the destination off — its type is no longer
// offered, or it is a Teams destination on a retired Office 365 connector URL — rather than its
// owner. A retired row is kept (its history and bindings stay readable) but can never be re-enabled;
// `owners_notified_at` records that the organization's owners were emailed about it, once
// (lib/alerts/retirement.ts).
export const alertChannels = pgTable(
	"alert_channels",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Coarse tenancy scope; community org_id = user_id via trigger.
		org_id: uuid().notNull(),
		type: alertChannelType().notNull(),
		name: text().notNull(),
		config: jsonb().$type<AlertChannelConfig>().default({}).notNull(),
		secret: jsonb().$type<EncryptedSecret>(),
		enabled: boolean().default(true).notNull(),
		is_verified: boolean().default(false).notNull(),
		last_verified_at: timestamp({ withTimezone: true }),
		retired_reason: text().$type<AlertChannelRetiredReason>(),
		retired_at: timestamp({ withTimezone: true }),
		owners_notified_at: timestamp({ withTimezone: true }),
		created_by: uuid().notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [index("idx_alert_channels_org").on(t.org_id)],
);

// A "policy" (UI name) binds a SET of event-key patterns to channels + shared routing.
// Each entry of `event_patterns` is an exact key or a `*`-segment glob (`authz.*.denied`);
// `match` (field-equality) further narrows; `throttle_seconds` collapses repeats (0 =
// every event). Security patterns (`authz.*`) are gated by advancedAlerting at emit time.
// `escalate`/`recipient` are stored but inert until the ee/ escalation engine ships.
export const alertRules = pgTable(
	"alert_rules",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		name: text().notNull(),
		description: text(),
		event_patterns: text().array().default([]).notNull(),
		match: jsonb().$type<AlertRuleMatch>().default({}).notNull(),
		severity: alertSeverity().default("warning").notNull(),
		// Re-alert/dedupe window in seconds; 0 = fire on every matching event. Defaults to 300, the
		// same as the console form and the CLI, so a rule written by any surface means the same.
		throttle_seconds: integer().default(300).notNull(),
		// ee/ on-call routing (stored, inert until the escalation engine ships).
		escalate: boolean().default(false).notNull(),
		recipient: text(),
		enabled: boolean().default(true).notNull(),
		created_by: uuid().notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [index("idx_alert_rules_org").on(t.org_id)],
);

// rule ⇆ channels (M2M). Deleting either side drops the binding.
export const alertRuleChannels = pgTable(
	"alert_rule_channels",
	{
		rule_id: uuid()
			.notNull()
			.references(() => alertRules.id, { onDelete: "cascade" }),
		channel_id: uuid()
			.notNull()
			.references(() => alertChannels.id, { onDelete: "cascade" }),
		// Per-channel severity floor: a binding only delivers events at/above this level
		// (null = all severities). Refines routing on top of the rule-level match.
		min_severity: alertSeverity(),
	},
	(t) => [
		primaryKey({ columns: [t.rule_id, t.channel_id] }),
		index("idx_alert_rule_channels_channel").on(t.channel_id),
	],
);

// One alert: a condition a rule watches, from the moment it opens until it resolves. Repeats of the
// same condition (the same org, rule, signal and subject) bump this row rather than opening another;
// the partial unique index admits one unresolved alert per condition, so concurrent emits from several
// instances converge on one row (lib/alerts/lifecycle.ts). `rule_key` is the rule's id as text, or
// `builtin:<name>` for the built-in "Problems with alerting" rule, which has no alert_rules row; it is
// the uniqueness key because a NULL rule_id would make every built-in alert distinct. `rule_id` is
// SET NULL when the rule is deleted (its open alerts are resolved with reason `rule_changed` first),
// so history outlives the rule. Resolved alerts are kept 90 days.
export const alerts = pgTable(
	"alerts",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		rule_id: uuid().references(() => alertRules.id, { onDelete: "set null" }),
		rule_key: text().notNull(),
		// The emit key of the signal (system.deploy.failed).
		signal: text().notNull(),
		// The stable identity of the condition within its signal (env:<id>, runner:<id>, …).
		subject_key: text().notNull(),
		project_id: uuid(),
		environment_id: uuid(),
		severity: alertSeverity().notNull(),
		status: alertStatus().default("open").notNull(),
		title: text().notNull(),
		// How many events this alert has carried, the first included.
		events: integer().default(1).notNull(),
		first_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		last_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		// When the rule's destinations were last told about it (the opening send, a reminder or a
		// wake-up); the reminder sweep reads it.
		last_notified_at: timestamp({ withTimezone: true }),
		acknowledged_by: uuid(),
		acknowledged_at: timestamp({ withTimezone: true }),
		snoozed_until: timestamp({ withTimezone: true }),
		resolved_by: uuid(),
		resolved_at: timestamp({ withTimezone: true }),
		resolved_reason: text().$type<AlertResolvedReason>(),
		// The latest event's rendered context.
		context: jsonb().$type<AlertEventContext>().notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		uniqueIndex("idx_alerts_open_condition")
			.on(t.org_id, t.rule_key, t.signal, t.subject_key)
			.where(sql`status <> 'resolved'`),
		index("idx_alerts_org_status_last").on(t.org_id, t.status, t.last_at),
		index("idx_alerts_signal_subject").on(t.org_id, t.signal, t.subject_key),
		index("idx_alerts_resolved_at").on(t.resolved_at),
	],
);

// The durable delivery ledger. `context` is the rendered payload captured at emit
// time (replayable). The sweeper claims rows by (status, next_attempt_at); the
// Activity view reads by (org_id, created_at). rule_id/channel_id are SET NULL on
// delete so history outlives the rule/channel that produced it.
export const alertDeliveries = pgTable(
	"alert_deliveries",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		rule_id: uuid().references(() => alertRules.id, { onDelete: "set null" }),
		channel_id: uuid().references(() => alertChannels.id, {
			onDelete: "set null",
		}),
		// The alert this delivery tells about (lib/alerts/lifecycle.ts); null for a notice, a test
		// and an event outside the alert catalogue. SET NULL when the alert ages out.
		alert_id: uuid().references(() => alerts.id, { onDelete: "set null" }),
		event_key: text().notNull(),
		// Identity for throttle/dedupe (rule_id + channel + event subject); a non-dead
		// delivery with the same key inside the rule's window suppresses a repeat.
		dedupe_key: text(),
		// A once-only identity: when set, at most one delivery with this key can ever exist (the
		// unique index below), whatever the rule's throttle. The usage-threshold alert sets it to
		// rule + channel + meter + period + threshold so it is delivered once per threshold per period.
		latch_key: text(),
		context: jsonb().$type<AlertEventContext>().notNull(),
		status: alertDeliveryStatus().default("pending").notNull(),
		attempts: integer().default(0).notNull(),
		max_attempts: integer().default(5).notNull(),
		last_error: text(),
		next_attempt_at: timestamp({ withTimezone: true }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		sent_at: timestamp({ withTimezone: true }),
	},
	(t) => [
		index("idx_alert_deliveries_sweep").on(t.status, t.next_attempt_at),
		index("idx_alert_deliveries_org_created").on(t.org_id, t.created_at),
		index("idx_alert_deliveries_dedupe").on(t.dedupe_key, t.created_at),
		index("idx_alert_deliveries_alert").on(t.alert_id),
		// Per-rule volume (lib/alerts/rule-stats.ts): a rule's counts and the noisy-rule check.
		index("idx_alert_deliveries_org_rule_created").on(t.org_id, t.rule_id, t.created_at),
		uniqueIndex("idx_alert_deliveries_latch")
			.on(t.latch_key)
			.where(sql`latch_key IS NOT NULL`),
	],
);

export type AlertChannel = typeof alertChannels.$inferSelect;
export type NewAlertChannel = typeof alertChannels.$inferInsert;
export type AlertRule = typeof alertRules.$inferSelect;
export type NewAlertRule = typeof alertRules.$inferInsert;
export type AlertRuleChannel = typeof alertRuleChannels.$inferSelect;
export type Alert = typeof alerts.$inferSelect;
export type NewAlert = typeof alerts.$inferInsert;
export type AlertDelivery = typeof alertDeliveries.$inferSelect;
export type NewAlertDelivery = typeof alertDeliveries.$inferInsert;

// One try at sending one delivery (S2): what happened, how long it took, and the status the
// destination answered. A delivery is tried up to its max_attempts (5) over about 30 minutes, then
// given up (status `dead`), which raises the built-in "Destination failing" alert
// (lib/alerts/builtin.ts). `request_excerpt` is a redacted one-line summary — the destination
// type, the event key and the title — never a URL, a header, a signature or a body.
export const alertDeliveryAttempts = pgTable(
	"alert_delivery_attempts",
	{
		id: uuid().primaryKey().defaultRandom(),
		delivery_id: uuid()
			.notNull()
			.references(() => alertDeliveries.id, { onDelete: "cascade" }),
		org_id: uuid().notNull(),
		attempt: integer().notNull(),
		outcome: text().$type<AlertDeliveryAttemptOutcome>().notNull(),
		// The destination's HTTP status, when it answered; null for a refusal before any request
		// (no URL, the outbound guard) or a network failure.
		status_code: integer(),
		latency_ms: integer().notNull(),
		error: text(),
		request_excerpt: text(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		uniqueIndex("idx_alert_delivery_attempts_delivery").on(t.delivery_id, t.attempt),
		index("idx_alert_delivery_attempts_org_created").on(t.org_id, t.created_at),
	],
);

export type AlertDeliveryAttempt = typeof alertDeliveryAttempts.$inferSelect;
export type NewAlertDeliveryAttempt = typeof alertDeliveryAttempts.$inferInsert;
