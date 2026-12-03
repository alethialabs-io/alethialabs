// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The inbound support-email seams (lib/support/inbound, MAIL-S2 #7249): the env contract, the
// envelope checks, the SES receipt notification, Message-ID normalisation, sender trust, the case
// token and the thread rule. Every expected value below is written by hand from the issue's rule,
// not derived from the code under test.

import { afterEach, describe, expect, it } from "vitest";

import { allowedTopicArnsFromEnv, SES_EVENTS_TOPIC_ARNS_ENV } from "@/lib/email/ses-events-topic";
import { parseCaseSubjectToken, caseSubjectToken } from "@/lib/support/inbound/case-token";
import {
	hasRequiredSignatureVersion,
	isFreshSnsTimestamp,
	isSnsSubscribeUrl,
} from "@/lib/support/inbound/envelope";
import {
	readSupportInboundConfig,
	SUPPORT_INBOUND_ACCESS_KEY_ID_ENV,
	SUPPORT_INBOUND_BUCKET_ENV,
	SUPPORT_INBOUND_PREFIX_ENV,
	SUPPORT_INBOUND_REGION_ENV,
	SUPPORT_INBOUND_SECRET_ACCESS_KEY_ENV,
	SUPPORT_INBOUND_TOPIC_ARNS_ENV,
} from "@/lib/support/inbound/env";
import {
	normaliseMessageId,
	parseMessageIdList,
	threadCandidateIds,
	MAX_THREAD_CANDIDATES,
} from "@/lib/support/inbound/message-id";
import {
	checkReceiptAction,
	isSetupNotificationKey,
	parseSesReceivedNotification,
	verdictsOf,
	SWEPT_VERDICTS,
} from "@/lib/support/inbound/notification";
import {
	assessInboundTrust,
	normaliseInboundSubject,
	normaliseSenderAddress,
} from "@/lib/support/inbound/sender";
import { matchInboundThread, matchThread } from "@/lib/support/inbound/thread-match";
import type {
	InboundCaseRef,
	InboundSender,
	SupportInboundDirectory,
} from "@/lib/support/inbound/types";
import type { SnsMessage } from "@/lib/validations/ses-event";

const TOPIC = "arn:aws:sns:eu-central-1:604925221417:alethia-support-inbound";
const BUCKET = "alethia-support-inbound-604925221417";
const ENV_NAMES = [
	SUPPORT_INBOUND_TOPIC_ARNS_ENV,
	SUPPORT_INBOUND_BUCKET_ENV,
	SUPPORT_INBOUND_PREFIX_ENV,
	SUPPORT_INBOUND_REGION_ENV,
	SUPPORT_INBOUND_ACCESS_KEY_ID_ENV,
	SUPPORT_INBOUND_SECRET_ACCESS_KEY_ENV,
	SES_EVENTS_TOPIC_ARNS_ENV,
];
const saved = new Map(ENV_NAMES.map((n) => [n, process.env[n]]));

afterEach(() => {
	for (const [n, v] of saved) {
		if (v === undefined) delete process.env[n];
		else process.env[n] = v;
	}
});

/** Sets the full hosted contract. */
function setFullEnv(): void {
	process.env[SUPPORT_INBOUND_TOPIC_ARNS_ENV] = TOPIC;
	process.env[SUPPORT_INBOUND_BUCKET_ENV] = BUCKET;
	process.env[SUPPORT_INBOUND_PREFIX_ENV] = "support/";
	process.env[SUPPORT_INBOUND_REGION_ENV] = "eu-central-1";
	process.env[SUPPORT_INBOUND_ACCESS_KEY_ID_ENV] = "AKIAEXAMPLEEXAMPLE00";
	process.env[SUPPORT_INBOUND_SECRET_ACCESS_KEY_ENV] = "example-secret";
}

describe("env contract", () => {
	it("is unconfigured, naming every variable, when nothing is set", () => {
		for (const n of ENV_NAMES) delete process.env[n];
		expect(readSupportInboundConfig()).toEqual({
			configured: false,
			missing: [
				"ALETHIA_SUPPORT_INBOUND_TOPIC_ARNS",
				"ALETHIA_SUPPORT_INBOUND_BUCKET",
				"ALETHIA_SUPPORT_INBOUND_PREFIX",
				"ALETHIA_SUPPORT_INBOUND_REGION",
				"ALETHIA_SUPPORT_INBOUND_ACCESS_KEY_ID",
				"ALETHIA_SUPPORT_INBOUND_SECRET_ACCESS_KEY",
			],
		});
	});

	it("reads the hosted values", () => {
		setFullEnv();
		const r = readSupportInboundConfig();
		expect(r).toEqual({
			configured: true,
			config: {
				topicArns: [TOPIC],
				bucket: BUCKET,
				prefix: "support/",
				region: "eu-central-1",
				credentials: {
					accessKeyId: "AKIAEXAMPLEEXAMPLE00",
					secretAccessKey: "example-secret",
				},
			},
		});
	});

	it("treats a malformed value as missing, and a partial contract as unconfigured", () => {
		setFullEnv();
		process.env[SUPPORT_INBOUND_PREFIX_ENV] = "support";
		process.env[SUPPORT_INBOUND_BUCKET_ENV] = "bucket/with/slash";
		const r = readSupportInboundConfig();
		expect(r).toEqual({
			configured: false,
			missing: ["ALETHIA_SUPPORT_INBOUND_BUCKET", "ALETHIA_SUPPORT_INBOUND_PREFIX"],
		});
	});

	it("never reads the SES events topic list, and the generalised parser is per variable", () => {
		setFullEnv();
		delete process.env[SUPPORT_INBOUND_TOPIC_ARNS_ENV];
		process.env[SES_EVENTS_TOPIC_ARNS_ENV] = TOPIC;
		const r = readSupportInboundConfig();
		expect(r.configured).toBe(false);
		process.env[SUPPORT_INBOUND_TOPIC_ARNS_ENV] = ` ${TOPIC} , not-an-arn, arn:aws:sns:*:*:x`;
		expect(allowedTopicArnsFromEnv(SUPPORT_INBOUND_TOPIC_ARNS_ENV)).toEqual([TOPIC]);
	});
});

describe("envelope checks", () => {
	const now = new Date("2026-12-03T12:00:00.000Z");

	it("accepts a timestamp up to one hour old and five minutes ahead", () => {
		expect(isFreshSnsTimestamp("2026-12-03T11:00:00.000Z", now)).toBe(true);
		expect(isFreshSnsTimestamp("2026-12-03T10:59:59.000Z", now)).toBe(false);
		expect(isFreshSnsTimestamp("2026-12-03T12:05:00.000Z", now)).toBe(true);
		expect(isFreshSnsTimestamp("2026-12-03T12:05:01.000Z", now)).toBe(false);
		expect(isFreshSnsTimestamp("yesterday", now)).toBe(false);
	});

	it("requires SignatureVersion 2", () => {
		const base = { SignatureVersion: "2" } as const;
		expect(hasRequiredSignatureVersion({ ...envelope(), ...base })).toBe(true);
		expect(hasRequiredSignatureVersion({ ...envelope(), SignatureVersion: "1" })).toBe(false);
	});

	it("visits only an https SNS SubscribeURL", () => {
		expect(
			isSnsSubscribeUrl(
				"https://sns.eu-central-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=y",
			),
		).toBe(true);
		expect(isSnsSubscribeUrl("http://sns.eu-central-1.amazonaws.com/")).toBe(false);
		expect(isSnsSubscribeUrl("https://sns.eu-central-1.amazonaws.com.evil.test/")).toBe(false);
		expect(isSnsSubscribeUrl("https://evil.test/?sns.eu-central-1.amazonaws.com")).toBe(false);
		expect(isSnsSubscribeUrl("not a url")).toBe(false);
	});
});

/** A minimal SNS envelope. */
function envelope(): SnsMessage {
	return {
		Type: "Notification",
		MessageId: "m",
		TopicArn: TOPIC,
		Message: "{}",
		Timestamp: "2026-12-03T12:00:00.000Z",
		Signature: "s",
		SignatureVersion: "2",
		SigningCertURL: "https://sns.eu-central-1.amazonaws.com/cert.pem",
	};
}

/** A SES Received notification as the receipt rule sends it. */
function received(overrides: { messageId?: string; objectKey?: string; bucket?: string; type?: string } = {}): string {
	const messageId = overrides.messageId ?? "o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1";
	return JSON.stringify({
		notificationType: "Received",
		mail: {
			timestamp: "2026-12-03T11:59:58.123Z",
			source: "alice@example.com",
			messageId,
			destination: ["support@inbound.alethialabs.io"],
			headersTruncated: false,
			commonHeaders: {
				from: ["Alice <alice@example.com>"],
				subject: "Re: [CASE-000123] Cluster stuck",
				messageId: "<CAF00@mail.gmail.com>",
			},
		},
		receipt: {
			timestamp: "2026-12-03T11:59:58.123Z",
			spamVerdict: { status: "PASS" },
			virusVerdict: { status: "PASS" },
			spfVerdict: { status: "PASS" },
			dkimVerdict: { status: "PASS" },
			dmarcVerdict: { status: "PASS" },
			action: {
				type: overrides.type ?? "S3",
				topicArn: TOPIC,
				bucketName: overrides.bucket ?? BUCKET,
				objectKeyPrefix: "support/",
				objectKey: overrides.objectKey ?? `support/${messageId}`,
			},
		},
	});
}

describe("SES receipt notification", () => {
	it("parses a Received notification and records its verdicts", () => {
		const n = parseSesReceivedNotification(received());
		expect(n).not.toBeNull();
		expect(n && verdictsOf(n)).toEqual({ spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS" });
	});

	it("records an absent verdict as UNKNOWN", () => {
		const raw = JSON.parse(received());
		delete raw.receipt.dmarcVerdict;
		const n = parseSesReceivedNotification(JSON.stringify(raw));
		expect(n && verdictsOf(n).dmarc).toBe("UNKNOWN");
		expect(SWEPT_VERDICTS.dmarc).toBe("UNKNOWN");
	});

	it("refuses non-JSON, another notification type and an unknown verdict value", () => {
		expect(parseSesReceivedNotification("not json")).toBeNull();
		expect(parseSesReceivedNotification(JSON.stringify({ notificationType: "Bounce" }))).toBeNull();
		const raw = JSON.parse(received());
		raw.receipt.spamVerdict.status = "MAYBE";
		expect(parseSesReceivedNotification(JSON.stringify(raw))).toBeNull();
	});

	it("derives the one key it may fetch, and refuses every other action", () => {
		const expected = { bucket: BUCKET, prefix: "support/" };
		const ok = parseSesReceivedNotification(received());
		expect(ok && checkReceiptAction(ok, expected)).toEqual({
			ok: true,
			key: "support/o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1",
		});
		const cases: [Parameters<typeof received>[0], string][] = [
			[{ type: "Lambda" }, "not_s3_action"],
			[{ bucket: "someone-elses-bucket" }, "wrong_bucket"],
			[{ objectKey: "support/other-message" }, "wrong_key"],
			[{ objectKey: "elsewhere/o3vrnil0e2ic28trm7dfhrc2v0clambda4nbp0g1" }, "wrong_key"],
			[{ messageId: "AMAZON_SES_SETUP_NOTIFICATION" }, "setup_notification"],
		];
		for (const [o, refusal] of cases) {
			const n = parseSesReceivedNotification(received(o));
			expect(n && checkReceiptAction(n, expected)).toEqual({ ok: false, refusal });
		}
	});

	it("recognises the setup probe key under the prefix only", () => {
		expect(isSetupNotificationKey("support/AMAZON_SES_SETUP_NOTIFICATION", "support/")).toBe(true);
		expect(isSetupNotificationKey("support/abc", "support/")).toBe(false);
		expect(isSetupNotificationKey("AMAZON_SES_SETUP_NOTIFICATION", "support/")).toBe(false);
	});
});

describe("Message-ID normalisation", () => {
	it("strips brackets and whitespace, keeps the local part, lower-cases the domain", () => {
		expect(normaliseMessageId(" <Abc.123@Mail.Example.COM> ")).toBe("Abc.123@mail.example.com");
		expect(normaliseMessageId("abc@x")).toBe("abc@x");
	});

	it("is null for an id with no usable halves", () => {
		expect(normaliseMessageId("")).toBeNull();
		expect(normaliseMessageId("<>")).toBeNull();
		expect(normaliseMessageId("no-at-sign")).toBeNull();
		expect(normaliseMessageId("@domain")).toBeNull();
		expect(normaliseMessageId("local@")).toBeNull();
		expect(normaliseMessageId(`${"a".repeat(999)}@x`)).toBeNull();
	});

	it("reads bracketed ids and ignores trailing comment text", () => {
		expect(parseMessageIdList("<a@X.com> (message from Alice)")).toEqual(["a@x.com"]);
		expect(parseMessageIdList("<a@x>\r\n <b@Y>")).toEqual(["a@x", "b@y"]);
		expect(parseMessageIdList("a@x b@y")).toEqual(["a@x", "b@y"]);
		expect(parseMessageIdList(["<a@x>", "<b@y>"])).toEqual(["a@x", "b@y"]);
		expect(parseMessageIdList(undefined)).toEqual([]);
	});

	it("orders In-Reply-To first, then References newest to oldest, without duplicates", () => {
		expect(
			threadCandidateIds({
				inReplyTo: "<c@x>",
				references: "<a@x> <b@x> <c@x>",
			}),
		).toEqual(["c@x", "b@x", "a@x"]);
	});

	it("caps the candidates", () => {
		const refs = Array.from({ length: 80 }, (_, i) => `<id${i}@x>`).join(" ");
		expect(threadCandidateIds({ references: refs })).toHaveLength(MAX_THREAD_CANDIDATES);
		expect(threadCandidateIds({ references: refs })[0]).toBe("id79@x");
	});
});

describe("sender trust", () => {
	const pass = { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS" } as const;

	it("trusts From only on a DMARC PASS, whatever SPF says", () => {
		expect(assessInboundTrust(pass)).toEqual({ kind: "accept", authenticated: true });
		expect(assessInboundTrust({ ...pass, dmarc: "FAIL" })).toEqual({ kind: "accept", authenticated: false });
		expect(assessInboundTrust({ ...pass, dmarc: "GRAY", spf: "PASS" })).toEqual({
			kind: "accept",
			authenticated: false,
		});
		expect(assessInboundTrust(SWEPT_VERDICTS)).toEqual({ kind: "accept", authenticated: false });
	});

	it("rejects a spam or virus FAIL", () => {
		expect(assessInboundTrust({ ...pass, spam: "FAIL" })).toEqual({ kind: "reject", reason: "spam" });
		expect(assessInboundTrust({ ...pass, virus: "FAIL" })).toEqual({ kind: "reject", reason: "virus" });
	});

	it("normalises a sender address: local part exact, domain lower-case, plus kept", () => {
		expect(normaliseSenderAddress(" Alice+Support@Example.COM ")).toBe("Alice+Support@example.com");
		expect(normaliseSenderAddress("alice")).toBeNull();
		expect(normaliseSenderAddress("a@b@example.com")).toBeNull();
		expect(normaliseSenderAddress("alice@localhost")).toBeNull();
		expect(normaliseSenderAddress("al ice@example.com")).toBeNull();
	});

	it("builds a case subject: collapsed, trimmed, ≤ 200 characters, never empty", () => {
		expect(normaliseInboundSubject("  Cluster\r\n   stuck  ")).toBe("Cluster stuck");
		expect(normaliseInboundSubject("   ")).toBe("(no subject)");
		expect(normaliseInboundSubject(undefined)).toBe("(no subject)");
		expect(normaliseInboundSubject("x".repeat(250))).toHaveLength(200);
		expect(Array.from(normaliseInboundSubject("😀".repeat(250)))).toHaveLength(200);
	});
});

describe("case subject token", () => {
	it("round-trips the staff format", () => {
		expect(caseSubjectToken(123)).toBe("[CASE-000123]");
		expect(caseSubjectToken(1234567)).toBe("[CASE-1234567]");
		expect(parseCaseSubjectToken("Re: [CASE-000123] Cluster stuck")).toBe(123);
		expect(parseCaseSubjectToken("re: [case-000123]")).toBe(123);
	});

	it("takes the first token, and nothing without brackets or with zero", () => {
		expect(parseCaseSubjectToken("Fwd: [CASE-000007] Re: [CASE-000123]")).toBe(7);
		expect(parseCaseSubjectToken("CASE-000123")).toBeNull();
		expect(parseCaseSubjectToken("[CASE-000000]")).toBeNull();
		expect(parseCaseSubjectToken(undefined)).toBeNull();
	});
});

const ALICE: InboundSender = { userId: "u-alice", orgIds: ["org-a"] };
const caseRef = (over: Partial<InboundCaseRef> = {}): InboundCaseRef => ({
	id: "case-1",
	caseNumber: 123,
	userId: "u-alice",
	orgId: "org-a",
	status: "pending_customer",
	...over,
});

describe("thread rule (pure)", () => {
	const base = {
		authenticated: true,
		sender: ALICE,
		candidateIds: [] as string[],
		casesByMessageId: new Map<string, InboundCaseRef>(),
		caseByToken: null,
	};

	it("holds an unauthenticated or unknown sender as unmatched", () => {
		expect(matchThread({ ...base, authenticated: false })).toEqual({ kind: "unmatched", reason: "unauthenticated" });
		expect(matchThread({ ...base, sender: null })).toEqual({ kind: "unmatched", reason: "unknown_sender" });
	});

	it("threads on the first authorised Message-ID hit and moves the case to pending_support", () => {
		const mine = caseRef();
		const m = matchThread({ ...base, candidateIds: ["a@x", "b@x"], casesByMessageId: new Map([["b@x", mine]]) });
		expect(m).toEqual({ kind: "append", case: mine, via: "message_id", nextStatus: "pending_support", sender: ALICE });
	});

	it("falls through a hit on a case the sender may not touch", () => {
		const theirs = caseRef({ id: "case-x", userId: "u-mallory", orgId: "org-m" });
		const mine = caseRef();
		const m = matchThread({
			...base,
			candidateIds: ["guessed@x", "mine@x"],
			casesByMessageId: new Map([
				["guessed@x", theirs],
				["mine@x", mine],
			]),
		});
		expect(m.kind === "append" && m.case.id).toBe("case-1");
		expect(
			matchThread({ ...base, candidateIds: ["guessed@x"], casesByMessageId: new Map([["guessed@x", theirs]]) }),
		).toEqual({ kind: "new_case", previousCase: null, sender: ALICE });
		expect(matchThread({ ...base, caseByToken: theirs })).toEqual({ kind: "new_case", previousCase: null, sender: ALICE });
	});

	it("lets an org member reply to a colleague's case, but not a case with no org", () => {
		const colleagues = caseRef({ userId: "u-bob", orgId: "org-a", status: "open" });
		expect(matchThread({ ...base, caseByToken: colleagues })).toMatchObject({
			kind: "append",
			via: "subject_token",
			nextStatus: "open",
		});
		expect(matchThread({ ...base, caseByToken: caseRef({ userId: "u-bob", orgId: null }) })).toMatchObject({
			kind: "new_case",
		});
	});

	it("prefers a Message-ID hit over the subject token", () => {
		const viaId = caseRef({ id: "by-id" });
		const viaToken = caseRef({ id: "by-token" });
		const m = matchThread({
			...base,
			candidateIds: ["a@x"],
			casesByMessageId: new Map([["a@x", viaId]]),
			caseByToken: viaToken,
		});
		expect(m.kind === "append" && m.case.id).toBe("by-id");
	});

	it("opens a new case naming a closed one", () => {
		const closed = caseRef({ status: "closed" });
		expect(matchThread({ ...base, caseByToken: closed })).toEqual({ kind: "new_case", previousCase: closed, sender: ALICE });
	});

	it("moves a resolved case to pending_support and leaves pending_support alone", () => {
		expect(matchThread({ ...base, caseByToken: caseRef({ status: "resolved" }) })).toMatchObject({
			nextStatus: "pending_support",
		});
		expect(matchThread({ ...base, caseByToken: caseRef({ status: "pending_support" }) })).toMatchObject({
			nextStatus: "pending_support",
		});
	});
});

describe("thread rule (through the directory port)", () => {
	/** A directory that records every lookup it is asked. */
	function directory(sender: InboundSender | null, byId: Map<string, InboundCaseRef>, byNumber: InboundCaseRef | null) {
		const calls: string[] = [];
		const d: SupportInboundDirectory = {
			async resolveSender(address) {
				calls.push(`sender:${address}`);
				return sender;
			},
			async casesByEmailMessageId(ids) {
				calls.push(`ids:${ids.join(",")}`);
				return byId;
			},
			async caseByNumber(n) {
				calls.push(`number:${n}`);
				return byNumber;
			},
		};
		return { d, calls };
	}

	it("never resolves an unauthenticated sender", async () => {
		const { d, calls } = directory(ALICE, new Map(), null);
		const m = await matchInboundThread(d, {
			authenticated: false,
			from: "alice@example.com",
			subject: "[CASE-000123]",
			inReplyTo: "<a@x>",
			references: undefined,
		});
		expect(m).toEqual({ kind: "unmatched", reason: "unauthenticated" });
		expect(calls).toEqual([]);
	});

	it("resolves the normalised From, then looks up the candidates and the token", async () => {
		const mine = caseRef();
		const { d, calls } = directory(ALICE, new Map([["a@x.com", mine]]), null);
		const m = await matchInboundThread(d, {
			authenticated: true,
			from: "Alice@Example.COM",
			subject: "Re: [CASE-000123] help",
			inReplyTo: "<a@X.com>",
			references: "<z@x.com> <a@x.com>",
		});
		expect(m).toMatchObject({ kind: "append", via: "message_id" });
		expect(calls).toEqual(["sender:Alice@example.com", "ids:a@x.com,z@x.com", "number:123"]);
	});

	it("is unmatched for an unknown or malformed sender", async () => {
		const { d } = directory(null, new Map(), null);
		const base = { authenticated: true, subject: undefined, inReplyTo: undefined, references: undefined };
		expect(await matchInboundThread(d, { ...base, from: "stranger@example.com" })).toEqual({
			kind: "unmatched",
			reason: "unknown_sender",
		});
		const { d: d2, calls } = directory(ALICE, new Map(), null);
		expect(await matchInboundThread(d2, { ...base, from: "not-an-address" })).toEqual({
			kind: "unmatched",
			reason: "unknown_sender",
		});
		expect(calls).toEqual([]);
	});
});
