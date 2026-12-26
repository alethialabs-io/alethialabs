// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The delivery-attempt ledger and the retry schedule (design: alerts-final-2026-12-26, data model
// §6.5). Each try at a delivery writes one alert_delivery_attempts row; a delivery is tried up to its
// max_attempts (5) on the schedule below — about 30 minutes in all — and then given up.

import { getServiceDb } from "@/lib/db";
import { alertDeliveryAttempts, type NewAlertDeliveryAttempt } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import type { AlertChannelType } from "@/lib/db/schema/enums";

/**
 * How long to wait after failed attempt N (1-based) before the next: 1, 3, 8 and 18 minutes, so
 * five attempts span about 30 minutes. An attempt past the schedule waits as long as its last step.
 */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 180_000, 480_000, 1_080_000];

/** The wait after failed attempt `attempt` (1-based). */
export function retryDelayMs(attempt: number): number {
	const i = Math.min(Math.max(attempt, 1), RETRY_DELAYS_MS.length) - 1;
	return RETRY_DELAYS_MS[i];
}

/** The longest excerpt kept. */
const EXCERPT_MAX = 200;

/**
 * The redacted one-line summary of what was sent: the destination type, the event key and the
 * title. Never a URL, a header, a signature or a body — those carry the destination's secrets.
 */
export function requestExcerpt(type: AlertChannelType, eventKey: string, title: string): string {
	const line = `${type} ${eventKey}: ${title}`;
	return line.length > EXCERPT_MAX ? `${line.slice(0, EXCERPT_MAX - 1)}…` : line;
}

/** The HTTP status an error carries, when the destination answered with one. */
export function statusOf(err: unknown): number | null {
	if (err instanceof Error && "status" in err && typeof err.status === "number") return err.status;
	return null;
}

/** Records one attempt. Never throws: the ledger row must not fail the delivery it describes. */
export async function recordAttempt(row: NewAlertDeliveryAttempt): Promise<void> {
	try {
		await getServiceDb().insert(alertDeliveryAttempts).values(row).onConflictDoNothing();
	} catch (err) {
		log.warn("[alerts] could not record a delivery attempt", { delivery_id: row.delivery_id, err });
	}
}
