// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// incident.io (HTTP alert source, POST /v2/alert_events/http/{alert_source_config_id}). An alert is
// sent as `status: "firing"`; its resolve as `status: "resolved"` with the same `deduplication_key`,
// which closes what the firing event opened. The key is the alert's id (`dedupKey`, shared with
// PagerDuty), so repeats of one alert collapse into one incident.io alert and its resolve meets it.
// incident.io is told about every resolve whatever the rule says (ALWAYS_TOLD_ON_RESOLVE in
// lib/alerts/lifecycle.ts): an incident left open there is the failure this destination exists to
// avoid.
//
// The URL and the source's secret token are stored encrypted as two fields
// (lib/alerts/incident-io-source.ts); the token goes in the Authorization header, never the URL.
// verify() fires and then resolves one test alert, so a test never leaves anything open.

import type { AlertEventContext } from "@/types/jsonb.types";
import { decryptSecret } from "@/lib/crypto/secrets";
import type { AlertChannel } from "@/lib/db/schema";
import { dedupKey } from "./pagerduty";
import type { ChannelSender, DeliveryMessage } from "./types";
import { DestinationHttpError, TEST_CONTEXT, TEST_EVENT_KEY } from "./types";

const TIMEOUT_MS = 10_000;

/** The body incident.io's HTTP alert source accepts (AlertEventsCreateHTTPPayloadV2). */
export interface IncidentIoAlertEvent {
	title: string;
	status: "firing" | "resolved";
	deduplication_key: string;
	description?: string;
	source_url?: string;
	metadata?: Record<string, string>;
}

/** The source's URL and token, from the channel's encrypted secret. */
function source(channel: AlertChannel): { url: string; token: string } {
	const secret = channel.secret ? decryptSecret(channel.secret) : {};
	if (!secret.url) throw new Error("incident.io destination has no alert source URL configured");
	if (!secret.token) throw new Error("incident.io destination has no alert source token configured");
	return { url: secret.url, token: secret.token };
}

/**
 * The event for one delivery. `metadata` carries what incident.io's alert attributes can be mapped
 * from (severity, the event key, the resource), as strings: the source parses them by name.
 */
export function incidentIoEvent(context: AlertEventContext, eventKey: string): IncidentIoAlertEvent {
	const metadata: Record<string, string> = {
		source: "Alethia",
		event: eventKey,
		severity: context.severity ?? "warning",
	};
	if (context.alert_id) metadata.alert_id = context.alert_id;
	if (context.action) metadata.action = context.action;
	if (context.resource_type) metadata.resource_type = context.resource_type;
	if (context.resource_id) metadata.resource_id = context.resource_id;
	if (context.environment_stage) metadata.environment_stage = context.environment_stage;
	if (context.actor_id) metadata.actor = context.actor_id;
	if (context.reason) metadata.reason = context.reason;
	return {
		title: context.title,
		status: context.resolved ? "resolved" : "firing",
		deduplication_key: dedupKey(context),
		...(context.summary ? { description: context.summary } : {}),
		...(context.link ? { source_url: context.link } : {}),
		metadata,
	};
}

/** POSTs one event to the alert source. incident.io answers 202 Accepted. */
async function post(target: { url: string; token: string }, event: IncidentIoAlertEvent): Promise<void> {
	const res = await fetch(target.url, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${target.token}` },
		body: JSON.stringify(event),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) throw new DestinationHttpError("incident.io", res.status, res.statusText);
}

/** Sends one alert, or its resolve, to the destination's alert source. */
async function send(channel: AlertChannel, context: AlertEventContext, message: DeliveryMessage): Promise<void> {
	await post(source(channel), incidentIoEvent(context, message.eventKey));
}

/** Fires one test alert and resolves it at once, so the test leaves nothing open in incident.io. */
async function verify(channel: AlertChannel): Promise<void> {
	const target = source(channel);
	const context: AlertEventContext = { ...TEST_CONTEXT, subject_key: "verification" };
	await post(target, incidentIoEvent(context, TEST_EVENT_KEY));
	await post(target, incidentIoEvent({ ...context, resolved: true }, TEST_EVENT_KEY));
}

export const incidentIoSender: ChannelSender = { send, verify };
