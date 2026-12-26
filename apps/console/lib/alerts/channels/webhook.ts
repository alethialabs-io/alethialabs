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

/** Signs and posts one message. */
async function post(
	channel: AlertChannel,
	context: AlertEventContext,
	message: DeliveryMessage,
): Promise<void> {
	const { url, keys } = endpoint(channel);
	const body = webhookBody(channel, context, message);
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
