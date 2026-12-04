// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (MAIL-L4 #7251): `ingestInboundEmail` against real Postgres — the ledger insert, the
// case/message/attachment writes and the thread rule's lookups, through the real directory. Only the
// bucket and the attachment sink are in-memory fakes. What is pinned, each from contract #7249:
//
//   - idempotency on the SES messageId: a second delivery writes nothing (§3);
//   - DMARC FAIL ⇒ `unmatched`, no case (§5 authenticity);
//   - spam FAIL ⇒ `rejected` without the object ever being read; oversized ⇒ `rejected/too_large`;
//   - In-Reply-To on a staff message's id threads onto that case and reopens it (§5 step 1);
//   - a guessed Message-ID of SOMEONE ELSE's case falls through to a new case (§5 authorisation);
//   - a reply to a CLOSED case opens a new case naming the old one;
//   - a swept message is `unmatched/no_notification`, and its later notification upgrades it once.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import {
	member,
	organization,
	supportCaseAttachments,
	supportCases,
	supportInboundEmails,
	supportMessages,
	user,
} from "@/lib/db/schema";
import { createSupportInboundDirectory } from "@/lib/support/inbound/directory";
import {
	ingestInboundEmail,
	type InboundIngestDeps,
	type InboundMessageInput,
	NO_NOTIFICATION_REASON,
} from "@/lib/support/inbound/ingest";
import { SWEPT_VERDICTS } from "@/lib/support/inbound/notification";
import type { InboundObject, SupportInboundObjectStore } from "@/lib/support/inbound/types";
import type { SupportInboundVerdicts } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

const db = () => getServiceDb();
const RUN = randomUUID().slice(0, 8);
const ADA = randomUUID(); // a console user with a verified address
const EVE = randomUUID(); // another verified user, in no org of Ada's
const ORG = randomUUID();
const ADA_EMAIL = `ada-${RUN}@example.test`;
const EVE_EMAIL = `eve-${RUN}@example.test`;

const PASS: SupportInboundVerdicts = { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS" };

/** The in-memory bucket: key → raw MIME (or a declared size with no body read). */
const objects = new Map<string, { bytes: Uint8Array; declared?: number }>();
const reads: string[] = [];
const uploaded = new Map<string, Uint8Array>();
const sesIds: string[] = [];
const caseIds: string[] = [];

const store: SupportInboundObjectStore = {
	async getObject(key: string): Promise<InboundObject | null> {
		reads.push(key);
		const o = objects.get(key);
		if (!o) return null;
		return {
			contentLength: o.declared ?? o.bytes.byteLength,
			body: (async function* () {
				yield o.bytes;
			})(),
		};
	},
	async *listObjects() {
		// The sweep's listing is not exercised here.
	},
};

/** The ingest ports: the real DB and directory, the fake bucket and sink. */
function deps(): InboundIngestDeps {
	return {
		db: db(),
		store,
		directory: createSupportInboundDirectory(db()),
		attachments: {
			put: async (key, body) => {
				uploaded.set(key, body);
			},
			del: async (key) => {
				uploaded.delete(key);
			},
		},
	};
}

/** Puts a raw message in the bucket and returns its ingest input. */
function stage(
	lines: string[],
	over: Partial<InboundMessageInput> & { declared?: number } = {},
): InboundMessageInput {
	const sesMessageId = `it${RUN}${randomUUID().replace(/-/g, "").slice(0, 20)}`;
	sesIds.push(sesMessageId);
	const key = `support/${sesMessageId}`;
	objects.set(key, { bytes: new TextEncoder().encode(lines.join("\r\n")), declared: over.declared });
	return {
		sesMessageId,
		key,
		receivedAt: new Date(),
		verdicts: PASS,
		fromHint: ADA_EMAIL,
		source: "notification",
		...over,
	};
}

/** A plain-text message from `from`. */
function mail(from: string, subject: string, extra: string[] = [], body = "Hello support"): string[] {
	return [`From: ${from}`, "To: support@alethialabs.io", `Subject: ${subject}`, ...extra, "", body];
}

/** The ledger row of a message. */
async function ledger(sesMessageId: string) {
	const [row] = await db()
		.select()
		.from(supportInboundEmails)
		.where(eq(supportInboundEmails.ses_message_id, sesMessageId));
	return row;
}

/** Opens a case for `userId` directly, with one staff message carrying `staffMessageId`. */
async function seedCase(userId: string, orgId: string, status: "open" | "closed" | "resolved", staffMessageId: string) {
	const [c] = await db()
		.insert(supportCases)
		.values({
			user_id: userId,
			org_id: orgId,
			type: "general",
			category: "other",
			subject: `seed ${RUN}`,
			status,
			contact: { notifyEmail: ADA_EMAIL, channel: "email" },
		})
		.returning({ id: supportCases.id, caseNumber: supportCases.case_number });
	if (!c) throw new Error("seed failed");
	caseIds.push(c.id);
	await db().insert(supportMessages).values({
		case_id: c.id,
		author_type: "staff",
		body: "staff reply",
		email_message_id: staffMessageId,
	});
	return c;
}

describeIfDb("support inbound ingest (MAIL-L4 #7251)", () => {
	beforeAll(async () => {
		await db().insert(user).values([
			{ id: ADA, email: ADA_EMAIL, emailVerified: true },
			{ id: EVE, email: EVE_EMAIL, emailVerified: true },
		]);
		await db().insert(organization).values({ id: ORG, name: `it-7251-${RUN}`, slug: `it-7251-${RUN}` });
		await db().insert(member).values({ organizationId: ORG, userId: ADA, role: "member" });
	});

	afterAll(async () => {
		const created = await db()
			.select({ id: supportInboundEmails.case_id })
			.from(supportInboundEmails)
			.where(inArray(supportInboundEmails.ses_message_id, sesIds));
		const ids = [...caseIds, ...created.flatMap((r) => (r.id ? [r.id] : []))];
		await db().delete(supportInboundEmails).where(inArray(supportInboundEmails.ses_message_id, sesIds));
		if (ids.length > 0) await db().delete(supportCases).where(inArray(supportCases.id, ids));
		await db().delete(supportCases).where(inArray(supportCases.user_id, [ADA, EVE]));
		await db().delete(member).where(eq(member.organizationId, ORG));
		await db().delete(organization).where(eq(organization.id, ORG));
		await db().delete(user).where(inArray(user.id, [ADA, EVE]));
	});

	it("creates a case from an authenticated, known sender — and a second delivery writes nothing", async () => {
		const input = stage(mail(ADA_EMAIL, "Cluster stuck", [`Message-ID: <first-${RUN}@example.test>`]));
		const first = await ingestInboundEmail(deps(), input);
		expect(first.status).toBe("case_created");

		const row = await ledger(input.sesMessageId);
		expect(row?.status).toBe("case_created");
		expect(row?.case_id).toBe(first.caseId);
		const [c] = await db().select().from(supportCases).where(eq(supportCases.id, first.caseId ?? ""));
		expect(c).toMatchObject({
			user_id: ADA,
			org_id: ADA,
			type: "general",
			category: "other",
			severity: "normal",
			status: "open",
			subject: "Cluster stuck",
		});
		expect(c?.contact).toEqual({ notifyEmail: ADA_EMAIL, channel: "email" });
		const msgs = await db().select().from(supportMessages).where(eq(supportMessages.case_id, first.caseId ?? ""));
		expect(msgs).toHaveLength(1);
		expect(msgs[0]).toMatchObject({
			author_type: "customer",
			author_id: ADA,
			body: "Hello support",
			email_message_id: `first-${RUN}@example.test`,
		});

		const again = await ingestInboundEmail(deps(), input);
		expect(again.status).toBe("duplicate");
		const after = await db().select().from(supportMessages).where(eq(supportMessages.case_id, first.caseId ?? ""));
		expect(after).toHaveLength(1);
	});

	it("holds a DMARC FAIL as unmatched and resolves nobody", async () => {
		const input = stage(mail(ADA_EMAIL, "spoofed"), { verdicts: { ...PASS, dmarc: "FAIL" } });
		const out = await ingestInboundEmail(deps(), input);
		expect(out).toEqual({ status: "unmatched", reason: "unauthenticated" });
		const row = await ledger(input.sesMessageId);
		expect(row).toMatchObject({ status: "unmatched", reason: "unauthenticated", case_id: null });
	});

	it("holds an authenticated but unknown sender as unmatched", async () => {
		const out = await ingestInboundEmail(deps(), stage(mail(`nobody-${RUN}@example.test`, "hi")));
		expect(out).toEqual({ status: "unmatched", reason: "unknown_sender" });
	});

	it("rejects spam without reading the object, and an oversized object without parsing it", async () => {
		const spam = stage(mail(ADA_EMAIL, "buy"), { verdicts: { ...PASS, spam: "FAIL" } });
		expect(await ingestInboundEmail(deps(), spam)).toEqual({ status: "rejected", reason: "spam" });
		expect(reads).not.toContain(spam.key);

		const big = stage(mail(ADA_EMAIL, "huge"), { declared: 40 * 1024 * 1024 + 1 });
		expect(await ingestInboundEmail(deps(), big)).toEqual({ status: "rejected", reason: "too_large" });
		expect((await ledger(big.sesMessageId))?.status).toBe("rejected");
	});

	it("threads a reply onto the case whose staff message it answers, and reopens it", async () => {
		const staffId = `staff-${RUN}-a@alethialabs.io`;
		const c = await seedCase(ADA, ADA, "resolved", staffId);
		const out = await ingestInboundEmail(
			deps(),
			stage(mail(ADA_EMAIL, "Re: thanks", [`In-Reply-To: <${staffId}>`], "It broke again.")),
		);
		expect(out).toMatchObject({ status: "threaded", caseId: c.id });
		const [after] = await db().select().from(supportCases).where(eq(supportCases.id, c.id));
		expect(after?.status).toBe("pending_support");
		expect(after?.last_author_type).toBe("customer");
	});

	it("threads by the subject token for an org member, with an attachment stored", async () => {
		const c = await seedCase(EVE, ORG, "open", `staff-${RUN}-b@alethialabs.io`);
		// Ada is a member of ORG, so she may reply to a case in it opened by someone else.
		const lines = [
			`From: ${ADA_EMAIL}`,
			`Subject: Re: [CASE-${String(c.caseNumber).padStart(6, "0")}] logs`,
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"attached",
			"--b",
			'Content-Type: text/plain; name="job.log"',
			'Content-Disposition: attachment; filename="job.log"',
			"",
			"log line",
			"--b--",
		];
		const out = await ingestInboundEmail(deps(), stage(lines));
		expect(out).toMatchObject({ status: "threaded", caseId: c.id });
		const atts = await db().select().from(supportCaseAttachments).where(eq(supportCaseAttachments.case_id, c.id));
		expect(atts).toHaveLength(1);
		expect(atts[0]).toMatchObject({ uploaded_by: ADA, file_name: "job.log", content_type: "text/plain" });
		expect(uploaded.has(atts[0]?.storage_key ?? "")).toBe(true);
	});

	it("does not let a guessed Message-ID inject into someone else's case", async () => {
		const staffId = `staff-${RUN}-c@alethialabs.io`;
		const eveCase = await seedCase(EVE, EVE, "open", staffId);
		const out = await ingestInboundEmail(
			deps(),
			stage(mail(ADA_EMAIL, "Re: not mine", [`In-Reply-To: <${staffId}>`])),
		);
		expect(out.status).toBe("case_created");
		expect(out.caseId).not.toBe(eveCase.id);
		const eveMsgs = await db().select().from(supportMessages).where(eq(supportMessages.case_id, eveCase.id));
		expect(eveMsgs).toHaveLength(1);
	});

	it("opens a new case naming the old one when the reply is to a closed case", async () => {
		const staffId = `staff-${RUN}-d@alethialabs.io`;
		const closed = await seedCase(ADA, ADA, "closed", staffId);
		const out = await ingestInboundEmail(deps(), stage(mail(ADA_EMAIL, "Re: again", [`References: <${staffId}>`])));
		expect(out.status).toBe("case_created");
		const [c] = await db().select().from(supportCases).where(eq(supportCases.id, out.caseId ?? ""));
		expect(c?.context).toEqual({ previousCaseNumber: closed.caseNumber });
		const [old] = await db().select().from(supportCases).where(eq(supportCases.id, closed.id));
		expect(old?.status).toBe("closed");
	});

	it("does not fail the case when the sender reuses a Message-ID already stored", async () => {
		const reused = `reused-${RUN}@example.test`;
		const one = await ingestInboundEmail(deps(), stage(mail(ADA_EMAIL, "one", [`Message-ID: <${reused}>`])));
		const two = await ingestInboundEmail(deps(), stage(mail(ADA_EMAIL, "two", [`Message-ID: <${reused}>`])));
		expect(one.status).toBe("case_created");
		expect(two.status).toBe("case_created");
		const [second] = await db().select().from(supportMessages).where(eq(supportMessages.case_id, two.caseId ?? ""));
		expect(second?.email_message_id).toBeNull();
	});

	it("files a swept message as unmatched/no_notification, then lets its notification upgrade it once", async () => {
		const swept = stage(mail(ADA_EMAIL, "while down"), { verdicts: SWEPT_VERDICTS, source: "sweep", fromHint: "" });
		expect(await ingestInboundEmail(deps(), swept)).toEqual({
			status: "unmatched",
			reason: NO_NOTIFICATION_REASON,
		});

		const notified = await ingestInboundEmail(deps(), { ...swept, verdicts: PASS, source: "notification" });
		expect(notified.status).toBe("case_created");
		expect((await ledger(swept.sesMessageId))?.status).toBe("case_created");

		const replay = await ingestInboundEmail(deps(), { ...swept, verdicts: PASS, source: "notification" });
		expect(replay.status).toBe("duplicate");
	});
});
