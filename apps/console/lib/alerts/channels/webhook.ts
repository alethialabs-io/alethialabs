// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Generic outbound webhook. POSTs the event as JSON, signed per Standard Webhooks
// (lib/alerts/webhook-signing.ts explains the headers, the generated secret and the transition from
// the legacy `X-Alethia-Signature`).
//
// The body (version 1):
//   { "type": "<event key>", "id": "<delivery id>", "timestamp": "<ISO 8601>", "data": { …event } }
// plus, for receivers written against the earlier body, `channel`, `event` and `sent_at` with their
// old meaning. Those three are deprecated; new receivers read `type`, `id` and `data`.
//
// A destination whose config says `format: "alertmanager"` is sent Prometheus Alertmanager's webhook
// body (version 4) instead — one alert per request — so a receiver written for Alertmanager
// (an incident tool, a chat bridge, a self-hosted relay) takes Alethia's alerts unchanged. See
// alertmanagerBody for the field mapping.

import { createHash } from "node:crypto";
import type { AlertEventContext } from "@/types/jsonb.types";
import { decryptSecret } from "@/lib/crypto/secrets";
import { safeDeliver } from "@/lib/net/ssrf-guard";
import type { AlertChannel } from "@/lib/db/schema";
import { signatureHeaders, type WebhookSigningKeys } from "../webhook-signing";
import type { ChannelSender, DeliveryMessage } from "./types";
import { DestinationHttpError, TEST_CONTEXT, testMessage } from "./types";

const TIMEOUT_MS = 10_000;

/** Reads the URL and signing keys from the channel's encrypted secret. */
function endpoint(channel: AlertChannel): { url: string; keys: WebhookSigningKeys } {
	const secret = channel.secret ? decryptSecret(channel.secret) : {};
	if (!secret.url) throw new Error("webhook channel has no URL configured");
	return {
		url: secret.url,
		keys: {
			signingSecret: secret.signingSecret,
			signingSecretPrev: secret.signingSecretPrev,
			signingSecretRotatedAt: secret.signingSecretRotatedAt,
			overlapUntil: channel.config.signing_overlap_until,
		},
	};
}

/** The version-1 body of one message. */
export function webhookBody(
	channel: Pick<AlertChannel, "name">,
	context: AlertEventContext,
	message: DeliveryMessage,
	sentAt: Date = new Date(),
): string {
	return JSON.stringify({
		type: message.eventKey,
		id: message.id,
		timestamp: message.occurredAt.toISOString(),
		data: context,
		// Deprecated: the earlier body, kept so existing receivers keep working.
		channel: channel.name,
		event: context,
		sent_at: sentAt.toISOString(),
	});
}

/** Alertmanager's "not ended" time: the zero time, as Alertmanager writes it for a firing alert. */
const ALERTMANAGER_OPEN_END = "0001-01-01T00:00:00Z";

/** The context fields copied into an Alertmanager alert's labels, when the event carries them. */
const LABEL_FIELDS = [
	"job_type",
	"project_id",
	"environment_id",
	"environment_stage",
	"cluster_id",
	"runner_id",
	"connection_id",
	"connector_slug",
	"resource_type",
	"resource_id",
] as const;

/**
 * The Prometheus Alertmanager webhook body (version 4) of one message, carrying one alert:
 *   labels       alertname = the event key, severity, and the event's ids (LABEL_FIELDS)
 *   annotations  summary = the title, description = the summary
 *   status       `resolved` when the event reports its condition ended, else `firing`
 *   fingerprint  a stable 16-hex digest of the alert the event belongs to (else its condition), so
 *                a receiver groups the raise and its resolve together
 *   generatorURL the console link
 */
export function alertmanagerBody(
	channel: Pick<AlertChannel, "name">,
	context: AlertEventContext,
	message: DeliveryMessage,
	sentAt: Date = new Date(),
): string {
	const status = context.resolved ? "resolved" : "firing";
	const labels: Record<string, string> = { alertname: message.eventKey, severity: context.severity ?? "info" };
	for (const field of LABEL_FIELDS) {
		const value = context[field];
		if (value) labels[field] = value;
	}
	const annotations: Record<string, string> = { summary: context.title };
	if (context.summary) annotations.description = context.summary;
	const identity =
		context.alert_id ?? context.subject_key ?? `${message.eventKey}:${context.resource_id ?? context.job_id ?? context.title}`;
	const fingerprint = createHash("sha256").update(identity).digest("hex").slice(0, 16);
	return JSON.stringify({
		version: "4",
		groupKey: `{}:{alertname="${message.eventKey}"}`,
		truncatedAlerts: 0,
		status,
		receiver: channel.name,
		groupLabels: { alertname: message.eventKey },
		commonLabels: labels,
		commonAnnotations: annotations,
		externalURL: context.link && URL.canParse(context.link) ? new URL(context.link).origin : "",
		alerts: [
			{
				status,
				labels,
				annotations,
				startsAt: message.occurredAt.toISOString(),
				endsAt: context.resolved ? sentAt.toISOString() : ALERTMANAGER_OPEN_END,
				generatorURL: context.link ?? "",
				fingerprint,
			},
		],
	});
}

/** Signs and posts one message. */
async function post(
	channel: AlertChannel,
	context: AlertEventContext,
	message: DeliveryMessage,
): Promise<void> {
	const { url, keys } = endpoint(channel);
	const body =
		channel.config.format === "alertmanager"
			? alertmanagerBody(channel, context, message)
			: webhookBody(channel, context, message);
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"user-agent": "Alethia-Alerts/1",
		...signatureHeaders(keys, message.id, body),
	};
	const res = await safeDeliver(url, {
		method: "POST",
		headers,
		body,
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new DestinationHttpError("webhook", res.status, res.statusText);
	}
}

export const webhookSender: ChannelSender = {
	send: post,
	verify: (channel) => post(channel, TEST_CONTEXT, testMessage()),
};
