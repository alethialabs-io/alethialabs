// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import type { AlertEventContext } from "@/types/jsonb.types";
import type { AlertChannel } from "@/lib/db/schema";

/**
 * The identity of one message to a destination. `id` is the delivery's id, the same on every retry,
 * so a receiver can recognise a repeat (the webhook's `webhook-id`); `eventKey` is the event's key
 * (`system.deploy.failed`), so a receiver can route on it.
 */
export interface DeliveryMessage {
	id: string;
	eventKey: string;
	occurredAt: Date;
}

/**
 * One delivery transport (email, webhook, PagerDuty, Teams, Google Chat, Mattermost). `send`
 * dispatches a rendered event; `verify` powers the destination "Test" button (sends a synthetic event
 * so a user confirms a destination before binding rules). Both throw on failure — the dispatcher maps
 * the throw onto the delivery ledger.
 */
export interface ChannelSender {
	send(channel: AlertChannel, context: AlertEventContext, message: DeliveryMessage): Promise<void>;
	verify(channel: AlertChannel): Promise<void>;
}

/** The synthetic payload used by the "Test" button. */
export const TEST_CONTEXT: AlertEventContext = {
	title: "Test alert from Alethia",
	summary:
		"This is a test delivery to confirm the channel is wired correctly. No action needed.",
	severity: "info",
};

/** The event key a test delivery carries. */
export const TEST_EVENT_KEY = "alethia.test";

/** A fresh message identity for a test delivery. */
export function testMessage(): DeliveryMessage {
	return { id: `msg_test_${randomUUID()}`, eventKey: TEST_EVENT_KEY, occurredAt: new Date() };
}

/**
 * A destination answered with a non-2xx status. The message is the one the ledger shows (`Google
 * Chat responded 502 Bad Gateway`); `status` is recorded on the delivery attempt.
 */
export class DestinationHttpError extends Error {
	readonly status: number;

	constructor(destination: string, status: number, statusText: string) {
		super(`${destination} responded ${status} ${statusText}`.trim());
		this.name = "DestinationHttpError";
		this.status = status;
	}
}
