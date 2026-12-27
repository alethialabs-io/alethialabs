// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// PagerDuty (Events API v2). Triggers an incident via the integration routing key
// (stored encrypted, no URL). verify() triggers then immediately resolves the same
// dedup_key so a test never leaves an open incident or pages the on-call.
//
// RESOLVE. An event whose context says `resolved: true` — the source knows the condition it raised
// has ended — is sent as `event_action: "resolve"` with the same dedup key, which closes the incident
// the earlier trigger opened. The dedup key is the event's `subject_key` when it has one, so the raise
// and its resolve meet on one key. Today the audit-log stream is the source that reports both edges
// (a destination failing, then active again); most other sources raise only, and their incidents are
// closed by hand until alerts carry state.

import type { AlertEventContext } from "@/types/jsonb.types";
import { decryptSecret } from "@/lib/crypto/secrets";
import type { AlertChannel } from "@/lib/db/schema";
import type { AlertSeverity } from "@/lib/db/schema/enums";
import type { ChannelSender } from "./types";
import { DestinationHttpError, TEST_CONTEXT } from "./types";

const ENDPOINT = "https://events.pagerduty.com/v2/enqueue";
const TIMEOUT_MS = 10_000;

// PagerDuty severities: critical | error | warning | info.
const SEVERITY_MAP: Record<AlertSeverity, string> = {
	info: "info",
	warning: "warning",
	critical: "critical",
};

/** Reads the integration routing key from the channel's encrypted secret. */
function routingKey(channel: AlertChannel): string {
	const secret = channel.secret ? decryptSecret(channel.secret) : {};
	if (!secret.routingKey) {
		throw new Error("PagerDuty channel has no routing key configured");
	}
	return secret.routingKey;
}

/**
 * A stable dedup key so repeats of the same condition collapse into one incident and its resolve
 * closes it: the alert's id when the event belongs to one (lib/alerts/lifecycle.ts), else the
 * event's `subject_key` when it carries one, else its resource, job or title.
 */
export function dedupKey(context: AlertEventContext): string {
	if (context.alert_id) return `alethia:alert:${context.alert_id}`;
	if (context.subject_key) return `alethia:${context.subject_key}`;
	const subject = context.resource_id ?? context.job_id ?? context.title;
	return `alethia:${context.resource_type ?? "alert"}:${subject}`;
}

async function enqueue(
	routing_key: string,
	event_action: "trigger" | "resolve",
	dedup_key: string,
	payload?: Record<string, unknown>,
): Promise<void> {
	const res = await fetch(ENDPOINT, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			routing_key,
			event_action,
			dedup_key,
			...(payload ? { payload } : {}),
		}),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new DestinationHttpError("PagerDuty", res.status, res.statusText);
	}
}

async function send(
	channel: AlertChannel,
	context: AlertEventContext,
): Promise<void> {
	if (context.resolved) {
		await enqueue(routingKey(channel), "resolve", dedupKey(context));
		return;
	}
	await enqueue(routingKey(channel), "trigger", dedupKey(context), {
		summary: context.title,
		severity: SEVERITY_MAP[context.severity ?? "warning"] ?? "warning",
		source: "Alethia",
		custom_details: {
			...(context.summary ? { summary: context.summary } : {}),
			...(context.actor_id ? { actor: context.actor_id } : {}),
			...(context.action ? { action: context.action } : {}),
			...(context.resource_type
				? { resource_type: context.resource_type }
				: {}),
			...(context.resource_id ? { resource_id: context.resource_id } : {}),
			...(context.reason ? { reason: context.reason } : {}),
			...(context.link ? { link: context.link } : {}),
		},
	});
}

async function verify(channel: AlertChannel): Promise<void> {
	const key = routingKey(channel);
	const dedup = "alethia:verification";
	await enqueue(key, "trigger", dedup, {
		summary: TEST_CONTEXT.title,
		severity: "info",
		source: "Alethia",
	});
	// Resolve immediately so the test doesn't leave an open incident.
	await enqueue(key, "resolve", dedup);
}

export const pagerdutySender: ChannelSender = { send, verify };
