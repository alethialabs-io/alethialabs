// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The request chain of `POST /api/webhooks/support-inbound` (MAIL-L4 #7251; contract #7249 §1–§3),
// with its side effects injected so the order of the checks is what the tests exercise. Every
// refusal is a non-2xx that writes nothing; the order is the contract's:
//
//   body cap → SNS envelope (zod) → configuration (503) → exact topic ARN (403) → signature (403) →
//   SignatureVersion "2" (403) → freshness (403) → type: confirm / unsubscribe / notification.
//
// A notification then names its object only through `checkReceiptAction`, which re-derives the key
// from the configuration; a mismatch is a 400 plus an audit line. Responses never echo mail content.

import { snsMessageSchema, type SnsMessage } from "@/lib/validations/ses-event";
import { isAllowedTopicArn } from "@/lib/email/ses-events-topic";
import { log } from "@/lib/observability/log";
import {
	hasRequiredSignatureVersion,
	isFreshSnsTimestamp,
	isSnsSubscribeUrl,
	MAX_SNS_BODY_BYTES,
} from "./envelope";
import type { SupportInboundConfig, SupportInboundConfigResult } from "./env";
import type { InboundIngestOutcome, InboundMessageInput } from "./ingest";
import {
	checkReceiptAction,
	parseSesReceivedNotification,
	verdictsOf,
} from "./notification";

/** What the chain needs from the outside world. */
export interface SupportInboundRouteDeps {
	readConfig: () => SupportInboundConfigResult;
	verifySignature: (msg: SnsMessage) => Promise<boolean>;
	/** GETs a SubscribeURL (already host-checked). */
	confirmSubscription: (url: string) => Promise<void>;
	ingest: (config: SupportInboundConfig, input: InboundMessageInput) => Promise<InboundIngestOutcome>;
	now: () => Date;
}

const auditLog = log.child({ component: "support-inbound" });

/** A plain-text response. */
function reply(status: number, text: string): Response {
	return new Response(text, { status, headers: { "content-type": "text/plain" } });
}

/**
 * The request body as text, or null when it is larger than SNS's own cap. Reads the stream and stops
 * past the cap, so a declared Content-Length is never what decides.
 */
export async function readCappedBody(req: Request, cap: number): Promise<string | null> {
	if (!req.body) return "";
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > cap) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		bytes.set(c, offset);
		offset += c.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/** Runs the whole chain for one request. */
export async function handleSupportInboundPost(
	req: Request,
	deps: SupportInboundRouteDeps,
): Promise<Response> {
	// 1. Envelope shape.
	const raw = await readCappedBody(req, MAX_SNS_BODY_BYTES);
	if (raw === null) return reply(400, "body too large");
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return reply(400, "invalid json");
	}
	const envelope = snsMessageSchema.safeParse(json);
	if (!envelope.success) return reply(400, "invalid sns message");
	const msg = envelope.data;

	// 2. Configuration, then the exact topic. Names the missing variables, never a value.
	const cfg = deps.readConfig();
	if (!cfg.configured) {
		return reply(503, `support inbound is not configured: ${cfg.missing.join(", ")}`);
	}
	const { config } = cfg;
	if (!isAllowedTopicArn(msg.TopicArn, config.topicArns)) {
		return reply(403, "unexpected topic");
	}

	// 3. Signature, and the pinned version on top of it.
	if (!(await deps.verifySignature(msg))) {
		return reply(403, "signature verification failed");
	}
	if (!hasRequiredSignatureVersion(msg)) {
		return reply(403, "unsupported signature version");
	}

	// 4. Freshness: old mail is the reconcile sweep's, never a replayed POST's.
	if (!isFreshSnsTimestamp(msg.Timestamp, deps.now())) {
		return reply(403, "stale or future timestamp");
	}

	// 5. Type.
	if (msg.Type === "SubscriptionConfirmation") {
		if (!msg.SubscribeURL || !isSnsSubscribeUrl(msg.SubscribeURL)) {
			return reply(400, "invalid subscribe url");
		}
		try {
			await deps.confirmSubscription(msg.SubscribeURL);
		} catch (err) {
			auditLog.error("support inbound subscription confirmation failed", { err });
			return reply(502, "subscription confirmation failed");
		}
		auditLog.info("support inbound subscription confirmed", { topic: msg.TopicArn });
		return reply(200, "ok");
	}
	if (msg.Type === "UnsubscribeConfirmation") return reply(200, "ok");

	const notification = parseSesReceivedNotification(msg.Message);
	if (notification === null) return reply(400, "invalid receipt notification");
	const action = checkReceiptAction(notification, {
		bucket: config.bucket,
		prefix: config.prefix,
	});
	if (!action.ok) {
		// SES's own rule-creation probe is acknowledged and otherwise ignored.
		if (action.refusal === "setup_notification") return reply(200, "ignored");
		auditLog.warn("support inbound notification refused", {
			refusal: action.refusal,
			snsMessageId: msg.MessageId,
		});
		return reply(400, "unexpected receipt action");
	}

	const { mail } = notification;
	try {
		const outcome = await deps.ingest(config, {
			sesMessageId: mail.messageId,
			key: action.key,
			receivedAt: new Date(mail.timestamp),
			verdicts: verdictsOf(notification),
			fromHint: mail.commonHeaders.from?.[0] ?? mail.source,
			source: "notification",
		});
		auditLog.info("support inbound email processed", {
			sesMessageId: mail.messageId,
			status: outcome.status,
			reason: outcome.reason,
			caseNumber: outcome.caseNumber,
		});
		return reply(200, "ok");
	} catch (err) {
		// Transient (S3, the database): 5xx so SNS retries; the sweep is the backstop after that.
		auditLog.error("support inbound email failed; SNS will retry", {
			sesMessageId: mail.messageId,
			err,
		});
		return reply(503, "temporarily unavailable");
	}
}
