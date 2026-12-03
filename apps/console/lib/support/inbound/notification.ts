// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SES receipt notification an inbound support email arrives as (MAIL-S2 #7249): the SNS
// envelope's `Message`, JSON with `notificationType: "Received"`. External input — parsed with zod
// before anything acts on it — and the ONLY source of the S3 key the route fetches, so the key is
// re-derived from the configuration and the messageId rather than trusted from `receipt.action`.

import type {
	SupportInboundVerdicts,
	SupportInboundVerdictStatus,
} from "@repo/support/types";
import { z } from "zod";

/** The verdict values SES itself reports. `UNKNOWN` is never SES's; it is ours for "no notification". */
const sesVerdictStatus = z.enum([
	"PASS",
	"FAIL",
	"GRAY",
	"PROCESSING_FAILED",
	"DISABLED",
]);

/** A `receipt.<x>Verdict` object. Absent when SES did not evaluate it. */
const verdictSchema = z.object({ status: sesVerdictStatus }).optional();

/** SES's own probe, written to the bucket when the receipt rule is created. Never a message. */
export const SES_SETUP_NOTIFICATION_NAME = "AMAZON_SES_SETUP_NOTIFICATION";

/** The SES "Received" notification, reduced to the fields the inbound path reads. */
export const sesReceivedNotificationSchema = z.object({
	notificationType: z.literal("Received"),
	mail: z.object({
		// The idempotency key and the S3 object name: SES ids are alphanumerics (the setup probe adds `_`).
		messageId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
		timestamp: z.iso.datetime({ offset: true }),
		source: z.string(),
		destination: z.array(z.string()),
		commonHeaders: z.object({
			from: z.array(z.string()).optional(),
			subject: z.string().optional(),
			messageId: z.string().optional(),
		}),
	}),
	receipt: z.object({
		spamVerdict: verdictSchema,
		virusVerdict: verdictSchema,
		spfVerdict: verdictSchema,
		dkimVerdict: verdictSchema,
		dmarcVerdict: verdictSchema,
		action: z.object({
			type: z.string(),
			bucketName: z.string().optional(),
			objectKey: z.string().optional(),
		}),
	}),
});

export type SesReceivedNotification = z.infer<
	typeof sesReceivedNotificationSchema
>;

/**
 * Parses an SNS `Message` string as a SES Received notification. Returns null on anything else —
 * non-JSON, another notification type, a missing field — which the route answers with a 400.
 */
export function parseSesReceivedNotification(
	message: string,
): SesReceivedNotification | null {
	let json: unknown;
	try {
		json = JSON.parse(message);
	} catch {
		return null;
	}
	const parsed = sesReceivedNotificationSchema.safeParse(json);
	return parsed.success ? parsed.data : null;
}

/** One verdict as recorded: SES's status, or `UNKNOWN` when SES gave none. */
function verdictOf(
	v: { status: SupportInboundVerdictStatus } | undefined,
): SupportInboundVerdictStatus {
	return v?.status ?? "UNKNOWN";
}

/** The five verdicts to store on the ledger row (`support_inbound_emails.verdicts`). */
export function verdictsOf(n: SesReceivedNotification): SupportInboundVerdicts {
	return {
		spam: verdictOf(n.receipt.spamVerdict),
		virus: verdictOf(n.receipt.virusVerdict),
		spf: verdictOf(n.receipt.spfVerdict),
		dkim: verdictOf(n.receipt.dkimVerdict),
		dmarc: verdictOf(n.receipt.dmarcVerdict),
	};
}

/** The verdicts of a message the reconcile sweep found with no notification: all `UNKNOWN`. */
export const SWEPT_VERDICTS: SupportInboundVerdicts = {
	spam: "UNKNOWN",
	virus: "UNKNOWN",
	spf: "UNKNOWN",
	dkim: "UNKNOWN",
	dmarc: "UNKNOWN",
};

/** The one object key the inbound path ever fetches for a SES messageId. */
export function inboundObjectKey(prefix: string, sesMessageId: string): string {
	return `${prefix}${sesMessageId}`;
}

/** Whether `key` is SES's rule-creation probe under `prefix` — ignored by the route and the sweep. */
export function isSetupNotificationKey(key: string, prefix: string): boolean {
	return key === inboundObjectKey(prefix, SES_SETUP_NOTIFICATION_NAME);
}

/** Why a notification's S3 action is refused (a 400 plus an audit line in the route). */
export type ReceiptActionRefusal =
	| "not_s3_action"
	| "wrong_bucket"
	| "wrong_key"
	| "setup_notification";

/**
 * Checks the notification's `receipt.action` against the configured bucket and prefix: the action
 * must be `S3`, the bucket must be ours, and the key must be exactly prefix + `mail.messageId`. On
 * success it returns that key — derived, not echoed — so the caller never fetches a key a
 * notification merely named.
 */
export function checkReceiptAction(
	n: SesReceivedNotification,
	expected: { bucket: string; prefix: string },
): { ok: true; key: string } | { ok: false; refusal: ReceiptActionRefusal } {
	if (n.mail.messageId === SES_SETUP_NOTIFICATION_NAME) {
		return { ok: false, refusal: "setup_notification" };
	}
	const { action } = n.receipt;
	if (action.type !== "S3") return { ok: false, refusal: "not_s3_action" };
	if (action.bucketName !== expected.bucket) {
		return { ok: false, refusal: "wrong_bucket" };
	}
	const key = inboundObjectKey(expected.prefix, n.mail.messageId);
	if (action.objectKey !== key) return { ok: false, refusal: "wrong_key" };
	return { ok: true, key };
}
