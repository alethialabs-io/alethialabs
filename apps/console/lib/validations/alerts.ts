// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Input validators for the alerting server actions (drizzle-zod over the alerts
// schema, refined for the form shape). Destination secrets (a URL, a PagerDuty routing key, an incident.io token) arrive as
// plaintext fields and are encrypted in the action; a webhook's signing secret is never an input —
// Alethia generates it (lib/alerts/webhook-signing.ts). The JSONB `match`/`config` shapes are
// validated against their interfaces.

import { z } from "zod";
import { CREATABLE_CHANNEL_TYPES, RETIRED_TYPE_MESSAGE } from "@/lib/alerts/destination-types";
import { alertSeverity } from "@/lib/db/schema/enums";

// Only the creatable types: a retired type (Slack, Rocket.Chat, Discord) is refused with what to use.
const channelTypeEnum = z.enum(CREATABLE_CHANNEL_TYPES, { error: RETIRED_TYPE_MESSAGE });
const severityEnum = z.enum(alertSeverity.enumValues);

// An event-key pattern: dot-separated segments, lowercase, with `*` wildcards
// (authz.project.destroy.denied, authz.*.*.denied, system.job.*).
const eventPatternSchema = z
	.string()
	.min(1)
	.regex(/^[a-z0-9_]+(\.[a-z0-9_*]+)*$/, "Invalid event pattern.");

/** Plaintext channel secret fields, encrypted into the `secret` column server-side. */
const channelSecretSchema = z
	.object({
		url: z.string().url().optional(),
		// PagerDuty Events API v2 integration routing key (no URL).
		routingKey: z.string().min(1).optional(),
		// incident.io HTTP alert source secret token (its URL is `url`).
		token: z.string().min(1).optional(),
	})
	.partial();

/**
 * Create/update an alert channel. `recipients` for email; `secret` for the rest.
 * Destination presence (a URL / a recipient) is NOT enforced here because an edit may
 * legitimately omit the secret to keep the existing one — createChannel enforces it.
 */
export const channelInputSchema = z.object({
	type: channelTypeEnum,
	name: z.string().min(1).max(120),
	enabled: z.boolean().default(true),
	recipients: z.array(z.string().email()).optional(),
	secret: channelSecretSchema.optional(),
	/** A webhook's body: Alethia's own (`standard`, the default) or Prometheus Alertmanager's. */
	format: z.enum(["standard", "alertmanager"]).optional(),
});

export type ChannelInput = z.infer<typeof channelInputSchema>;

/** The default re-alert window of a rule, in seconds, on every surface (console, CLI, API). */
export const DEFAULT_THROTTLE_SECONDS = 300;

/** The field-equality match shape (mirrors AlertRuleMatch). */
export const ruleMatchSchema = z
	.object({
		job_types: z.array(z.string()).optional(),
		project_ids: z.array(z.string().uuid()).optional(),
		resource_types: z.array(z.string()).optional(),
		actions: z.array(z.string()).optional(),
		min_severity: severityEnum.optional(),
		environment_ids: z.array(z.string().uuid()).optional(),
		stages: z.array(z.enum(["production", "nonprod"])).optional(),
		repeat: z.enum(["once", "1h", "4h"]).optional(),
		notify_on_resolve: z.boolean().optional(),
	})
	.default({});

/** Create/update an alert policy (a set of event patterns + shared routing). */
export const policyInputSchema = z.object({
	name: z.string().min(1).max(120),
	description: z.string().max(500).optional(),
	event_patterns: z.array(eventPatternSchema).min(1, "Pick at least one event."),
	match: ruleMatchSchema,
	severity: severityEnum.default("warning"),
	// Re-alert/dedupe window in seconds (0 = every event); capped at 7 days. 300 matches the console
	// form and the CLI's --throttle default, so a rule means the same whichever surface made it.
	throttle_seconds: z.number().int().min(0).max(604_800).default(DEFAULT_THROTTLE_SECONDS),
	// ee/ on-call routing (stored, inert until escalation ships).
	escalate: z.boolean().default(false),
	recipient: z.string().max(120).optional(),
	enabled: z.boolean().default(true),
	// Channel bindings with an optional per-channel severity floor (null/absent = all). None is
	// allowed: every alert reaches in-app (this page and the bell) whatever else is bound. A rule
	// that watches notices only must bind one, because notices skip in-app — the actions check
	// that ({@link NOTICE_ONLY_NEEDS_DESTINATION}), since a refinement here would stop `extend`.
	channels: z.array(
		z.object({
			id: z.string().uuid(),
			min_severity: severityEnum.optional(),
		}),
	),
});

/** The refusal of a notices-only rule with no destination. */
export const NOTICE_ONLY_NEEDS_DESTINATION = "Notices never appear in-app. Choose where to send them.";

export type PolicyInput = z.infer<typeof policyInputSchema>;
