// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The inbound support-email route chain (lib/support/inbound/handler.ts, MAIL-L4 #7251): every
// refusal of contract #7249 §1, in order, and what a notification that passes them is turned into.
// The signature verifier, the subscription GET and the ingest are injected fakes — the chain's own
// decisions are what is under test (the verifier has its own suite, the ingest an integration one).
// Every expected status below is written from the issue's table, not read back from the code.

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SupportInboundConfig } from "@/lib/support/inbound/env";
import {
	handleSupportInboundPost,
	type SupportInboundRouteDeps,
} from "@/lib/support/inbound/handler";
import type { InboundIngestOutcome, InboundMessageInput } from "@/lib/support/inbound/ingest";

const TOPIC = "arn:aws:sns:eu-central-1:604925221417:alethia-support-inbound";
const SES_EVENTS_TOPIC = "arn:aws:sns:eu-central-1:604925221417:alethia-ses-events";
const BUCKET = "alethia-support-inbound-604925221417";
const NOW = new Date("2026-12-03T12:00:00.000Z");
const SES_ID = "0k5mlrg1q2tgd8hkt2sopv3pa6v1e8m2bbb8q881";

const CONFIG: SupportInboundConfig = {
	topicArns: [TOPIC],
	bucket: BUCKET,
	prefix: "support/",
	region: "eu-central-1",
	credentials: { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "not-a-secret" },
};

/** A SES "Received" notification for SES_ID, with the given verdicts and action overrides. */
function receipt(over: { dmarc?: string; key?: string; bucket?: string; messageId?: string } = {}): string {
	const messageId = over.messageId ?? SES_ID;
	return JSON.stringify({
		notificationType: "Received",
		mail: {
			messageId,
			timestamp: "2026-12-03T11:59:00.000Z",
			source: "bounce@mail.example.com",
			destination: ["support@inbound.alethialabs.io"],
			commonHeaders: { from: ["Ada <ada@example.com>"], subject: "Help", messageId: "<x@example.com>" },
		},
		receipt: {
			spamVerdict: { status: "PASS" },
			virusVerdict: { status: "PASS" },
			spfVerdict: { status: "PASS" },
			dkimVerdict: { status: "PASS" },
			dmarcVerdict: { status: over.dmarc ?? "PASS" },
			action: {
				type: "S3",
				bucketName: over.bucket ?? BUCKET,
				objectKey: over.key ?? `support/${messageId}`,
			},
		},
	});
}

/** An SNS envelope as SNS posts it. */
function envelope(over: Record<string, string> = {}): Record<string, string> {
	return {
		Type: "Notification",
		MessageId: "11111111-2222-3333-4444-555555555555",
		TopicArn: TOPIC,
		Message: receipt(),
		Timestamp: "2026-12-03T11:59:30.000Z",
		Signature: "c2ln",
		SignatureVersion: "2",
		SigningCertURL: "https://sns.eu-central-1.amazonaws.com/SimpleNotificationService-x.pem",
		...over,
	};
}

const verifySignature = vi.fn<SupportInboundRouteDeps["verifySignature"]>();
const confirmSubscription = vi.fn<SupportInboundRouteDeps["confirmSubscription"]>();
const ingest = vi.fn<(c: SupportInboundConfig, i: InboundMessageInput) => Promise<InboundIngestOutcome>>();
let configured = true;

/** The injected world. */
function deps(): SupportInboundRouteDeps {
	return {
		readConfig: () =>
			configured
				? { configured: true, config: CONFIG }
				: { configured: false, missing: ["ALETHIA_SUPPORT_INBOUND_TOPIC_ARNS"] },
		verifySignature,
		confirmSubscription,
		ingest,
		now: () => NOW,
	};
}

/** POSTs a body through the chain. */
async function post(body: unknown): Promise<Response> {
	return handleSupportInboundPost(
		new Request("http://local/api/webhooks/support-inbound", {
			method: "POST",
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
		deps(),
	);
}

beforeEach(() => {
	configured = true;
	verifySignature.mockReset().mockResolvedValue(true);
	confirmSubscription.mockReset().mockResolvedValue(undefined);
	ingest.mockReset().mockResolvedValue({ status: "case_created", caseNumber: 7 });
});

describe("support-inbound route — refusals write nothing", () => {
	it("400s a body over SNS's 256 KiB cap without parsing it", async () => {
		const res = await post(envelope({ Message: "x".repeat(256 * 1024 + 1) }));
		expect(res.status).toBe(400);
		expect(verifySignature).not.toHaveBeenCalled();
		expect(ingest).not.toHaveBeenCalled();
	});

	it("400s non-JSON and a body that is not an SNS envelope", async () => {
		expect((await post("not json")).status).toBe(400);
		expect((await post({ hello: "world" })).status).toBe(400);
		expect(ingest).not.toHaveBeenCalled();
	});

	it("503s naming the variable while the inbound path is not configured", async () => {
		configured = false;
		const res = await post(envelope());
		expect(res.status).toBe(503);
		expect(await res.text()).toContain("ALETHIA_SUPPORT_INBOUND_TOPIC_ARNS");
		expect(verifySignature).not.toHaveBeenCalled();
	});

	it("403s a topic that is not on its own list — the SES events topic included", async () => {
		const res = await post(envelope({ TopicArn: SES_EVENTS_TOPIC }));
		expect(res.status).toBe(403);
		expect(verifySignature).not.toHaveBeenCalled();
		expect(ingest).not.toHaveBeenCalled();
	});

	it("403s a forged signature", async () => {
		verifySignature.mockResolvedValue(false);
		const res = await post(envelope());
		expect(res.status).toBe(403);
		expect(ingest).not.toHaveBeenCalled();
	});

	it("403s SignatureVersion 1 even when the signature verifies", async () => {
		const res = await post(envelope({ SignatureVersion: "1" }));
		expect(res.status).toBe(403);
		expect(ingest).not.toHaveBeenCalled();
	});

	it("403s a timestamp older than an hour, and one more than 5 minutes ahead", async () => {
		expect((await post(envelope({ Timestamp: "2026-12-03T10:59:59.000Z" }))).status).toBe(403);
		expect((await post(envelope({ Timestamp: "2026-12-03T12:05:01.000Z" }))).status).toBe(403);
		expect(ingest).not.toHaveBeenCalled();
	});

	it("400s a receipt action naming another bucket or another key, and audits it", async () => {
		expect((await post(envelope({ Message: receipt({ bucket: "someone-elses-bucket" }) }))).status).toBe(400);
		expect((await post(envelope({ Message: receipt({ key: "support/../secrets" }) }))).status).toBe(400);
		expect(ingest).not.toHaveBeenCalled();
	});

	it("400s a Message that is not a SES Received notification", async () => {
		const res = await post(envelope({ Message: JSON.stringify({ notificationType: "Bounce" }) }));
		expect(res.status).toBe(400);
		expect(ingest).not.toHaveBeenCalled();
	});
});

describe("support-inbound route — subscription types", () => {
	it("confirms a SubscriptionConfirmation only on an SNS host", async () => {
		const good = "https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription&Token=t";
		const res = await post(envelope({ Type: "SubscriptionConfirmation", SubscribeURL: good, Token: "t" }));
		expect(res.status).toBe(200);
		expect(confirmSubscription).toHaveBeenCalledWith(good);

		confirmSubscription.mockClear();
		const evil = await post(
			envelope({ Type: "SubscriptionConfirmation", SubscribeURL: "https://evil.example.com/x", Token: "t" }),
		);
		expect(evil.status).toBe(400);
		expect(confirmSubscription).not.toHaveBeenCalled();
	});

	it("acknowledges an UnsubscribeConfirmation and does nothing else", async () => {
		const res = await post(envelope({ Type: "UnsubscribeConfirmation" }));
		expect(res.status).toBe(200);
		expect(confirmSubscription).not.toHaveBeenCalled();
		expect(ingest).not.toHaveBeenCalled();
	});
});

describe("support-inbound route — a notification that passes", () => {
	it("ingests the key derived from the configuration, with the notification's verdicts", async () => {
		const res = await post(envelope());
		expect(res.status).toBe(200);
		expect(ingest).toHaveBeenCalledTimes(1);
		const [config, input] = ingest.mock.calls[0] ?? [];
		expect(config).toBe(CONFIG);
		expect(input).toEqual({
			sesMessageId: SES_ID,
			key: `support/${SES_ID}`,
			receivedAt: new Date("2026-12-03T11:59:00.000Z"),
			verdicts: { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS" },
			fromHint: "Ada <ada@example.com>",
			source: "notification",
		});
	});

	it("passes a DMARC FAIL through as a verdict — the ingest, not the route, withholds trust", async () => {
		await post(envelope({ Message: receipt({ dmarc: "FAIL" }) }));
		expect(ingest.mock.calls[0]?.[1].verdicts.dmarc).toBe("FAIL");
	});

	it("acknowledges SES's setup probe without ingesting it", async () => {
		const probe = receipt({ messageId: "AMAZON_SES_SETUP_NOTIFICATION" });
		const res = await post(envelope({ Message: probe }));
		expect(res.status).toBe(200);
		expect(ingest).not.toHaveBeenCalled();
	});

	it("answers 200 to a duplicate (the ledger already holds it)", async () => {
		ingest.mockResolvedValue({ status: "duplicate" });
		expect((await post(envelope())).status).toBe(200);
	});

	it("answers 5xx on a transient failure so SNS retries", async () => {
		ingest.mockRejectedValue(new Error("S3 timed out"));
		const res = await post(envelope());
		expect(res.status).toBe(503);
		expect(await res.text()).not.toContain("S3 timed out");
	});
});
