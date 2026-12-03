// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The pure pieces of the inbound support-email path (MAIL-L4 #7251) that need no database or
// bucket: the MIME parse, quoted-history trimming, the attachment policy, the sweep's candidate
// filter, the streamed size cap and the sender-address match. Expected values are written by hand
// from contract #7249, not derived from the code under test.

import { checkedHeaders } from "@repo/email/send";
import { staffReplyThreading } from "@repo/support/email-thread";
import { describe, expect, it } from "vitest";

import { MAX_ATTACHMENT_BYTES } from "@/components/support/attachment-policy";
import { emailMatchesSender } from "@/lib/support/inbound/directory";
import { admitAttachments, MAX_INBOUND_ATTACHMENTS } from "@/lib/support/inbound/ingest";
import {
	EMPTY_BODY,
	htmlToPlainText,
	parseInboundMime,
	trimQuotedHistory,
} from "@/lib/support/inbound/mime";
import { InboundObjectTooLargeError, readObjectBytes } from "@/lib/support/inbound/s3-store";
import { normaliseMessageId, threadCandidateIds } from "@/lib/support/inbound/message-id";
import { sweepCandidates } from "@/lib/support/inbound/sweep";
import type { InboundAttachment } from "@/lib/support/inbound/types";

/** Raw MIME bytes from CRLF-joined lines. */
function mime(lines: string[]): Uint8Array {
	return new TextEncoder().encode(lines.join("\r\n"));
}

describe("parseInboundMime", () => {
	it("reads the threading headers, the From address and the text with its quote trimmed", async () => {
		const parsed = await parseInboundMime(
			mime([
				"From: Ada Lovelace <ada@Example.com>",
				"To: support@alethialabs.io",
				"Subject: Re: [CASE-000042] Cluster stuck",
				"Message-ID: <Reply-1@Mail.Example.COM>",
				"In-Reply-To: <staff-1@alethialabs.io>",
				"References: <first@alethialabs.io> <staff-1@alethialabs.io>",
				"Content-Type: text/plain; charset=utf-8",
				"",
				"Still failing after the retry.",
				"",
				"On Tue, 2 Dec 2026 at 10:00, Alethia Support <support@alethialabs.io> wrote:",
				"> Please retry the job.",
			]),
		);
		expect(parsed.from).toBe("ada@Example.com");
		expect(parsed.subject).toBe("Re: [CASE-000042] Cluster stuck");
		expect(parsed.rfcMessageId).toBe("Reply-1@mail.example.com");
		expect(parsed.inReplyTo).toBe("<staff-1@alethialabs.io>");
		expect(parsed.references).toBe("<first@alethialabs.io> <staff-1@alethialabs.io>");
		expect(parsed.text).toBe("Still failing after the retry.");
		expect(parsed.attachments).toEqual([]);
	});

	it("derives the text from an HTML-only message and never keeps markup", async () => {
		const parsed = await parseInboundMime(
			mime([
				"From: ada@example.com",
				"Subject: html",
				"Content-Type: text/html; charset=utf-8",
				"",
				"<p>Hello <b>support</b></p><script>alert(1)</script>",
			]),
		);
		expect(parsed.text).toContain("Hello");
		expect(parsed.text).toContain("support");
		expect(parsed.text).not.toContain("<b>");
		expect(parsed.rfcMessageId).toBeNull();
	});

	it("returns attachments with their bytes", async () => {
		const parsed = await parseInboundMime(
			mime([
				"From: ada@example.com",
				"Subject: logs",
				'Content-Type: multipart/mixed; boundary="b1"',
				"",
				"--b1",
				"Content-Type: text/plain",
				"",
				"see attached",
				"--b1",
				'Content-Type: text/plain; name="job.log"',
				'Content-Disposition: attachment; filename="job.log"',
				"Content-Transfer-Encoding: base64",
				"",
				Buffer.from("line one\n").toString("base64"),
				"--b1--",
			]),
		);
		expect(parsed.text).toBe("see attached");
		expect(parsed.attachments).toHaveLength(1);
		expect(parsed.attachments[0]?.fileName).toBe("job.log");
		expect(new TextDecoder().decode(parsed.attachments[0]?.content)).toBe("line one\n");
		expect(parsed.attachments[0]?.sizeBytes).toBe(9);
	});

	it("stores a placeholder for a message with no text", async () => {
		const parsed = await parseInboundMime(mime(["From: ada@example.com", "Subject: empty", "", ""]));
		expect(parsed.text).toBe(EMPTY_BODY);
	});
});

describe("trimQuotedHistory", () => {
	it("cuts at an Outlook original-message rule and drops trailing > lines", () => {
		expect(trimQuotedHistory("Thanks!\n\n-----Original Message-----\nFrom: x")).toBe("Thanks!");
		expect(trimQuotedHistory("Thanks!\n> quoted\n>\n")).toBe("Thanks!");
	});

	it("keeps the whole text when it is all quote", () => {
		expect(trimQuotedHistory("> only a quote")).toBe("> only a quote");
	});
});

describe("admitAttachments — the console's one attachment policy", () => {
	/** An attachment of `size` bytes. */
	const att = (fileName: string, contentType: string, size = 10): InboundAttachment => ({
		fileName,
		contentType,
		sizeBytes: size,
		content: new Uint8Array(size),
	});

	it("keeps allowlisted types, resolving an uninformative type from the extension", () => {
		const { admitted, dropped } = admitAttachments([
			att("trace.log", "application/octet-stream"),
			att("shot.png", "image/png"),
			att("payload.exe", "application/x-msdownload"),
		]);
		expect(admitted.map((a) => [a.fileName, a.contentType])).toEqual([
			["trace.log", "text/plain"],
			["shot.png", "image/png"],
		]);
		expect(dropped).toBe(1);
	});

	it("drops an empty or oversized file, and anything past the count cap", () => {
		const many = Array.from({ length: MAX_INBOUND_ATTACHMENTS + 2 }, (_, i) => att(`f${i}.txt`, "text/plain"));
		expect(admitAttachments(many)).toMatchObject({ dropped: 2 });
		expect(admitAttachments([att("big.txt", "text/plain", MAX_ATTACHMENT_BYTES + 1)]).admitted).toEqual([]);
		expect(admitAttachments([att("none.txt", "text/plain", 0)]).admitted).toEqual([]);
	});
});

describe("sweepCandidates", () => {
	const now = new Date("2026-12-03T12:00:00.000Z");
	const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);

	it("skips the setup probe, foreign names, other prefixes and objects under 5 minutes old", () => {
		const out = sweepCandidates(
			[
				{ key: "support/AMAZON_SES_SETUP_NOTIFICATION", lastModified: at(60) },
				{ key: "support/abc123", lastModified: at(4) },
				{ key: "support/def456", lastModified: at(6) },
				{ key: "support/old999", lastModified: at(600) },
				{ key: "support/nested/key", lastModified: at(60) },
				{ key: "other/ghi789", lastModified: at(60) },
			],
			"support/",
			now,
		);
		expect(out.map((c) => c.sesMessageId)).toEqual(["old999", "def456"]);
	});
});

describe("readObjectBytes", () => {
	/** An async stream of the given chunk sizes. */
	async function* chunks(sizes: number[]): AsyncIterable<Uint8Array> {
		for (const n of sizes) yield new Uint8Array(n);
	}

	it("concatenates within the cap and refuses mid-stream past it", async () => {
		const ok = await readObjectBytes({ contentLength: 6, body: chunks([2, 4]) }, 6);
		expect(ok.byteLength).toBe(6);
		await expect(readObjectBytes({ contentLength: 6, body: chunks([4, 4]) }, 6)).rejects.toBeInstanceOf(
			InboundObjectTooLargeError,
		);
	});
});

describe("emailMatchesSender", () => {
	it("matches the domain case-insensitively and the local part exactly", () => {
		expect(emailMatchesSender("Ada@EXAMPLE.com", "Ada@example.com")).toBe(true);
		expect(emailMatchesSender("ada@example.com", "Ada@example.com")).toBe(false);
		expect(emailMatchesSender("ada+ops@example.com", "ada@example.com")).toBe(false);
	});
});

describe("htmlToPlainText", () => {
	it("drops script/style content and comments, breaks on blocks, decodes entities", () => {
		expect(
			htmlToPlainText(
				"<html><head><style>p{}</style></head><body><p>A &amp; B</p><!-- x --><script>bad()</script>line<br>two&#33;</body></html>",
			),
		).toBe("A & B\nline\ntwo!");
	});

	it("treats an unterminated tag as the end of the text", () => {
		expect(htmlToPlainText("kept <a href='x")).toBe("kept");
	});

	it("stays linear on pathological input", () => {
		const started = Date.now();
		htmlToPlainText("<".repeat(200_000) + " ".repeat(200_000));
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe("staffReplyThreading — the outbound half", () => {
	it("carries our id as the newest References entry and the newest thread id as In-Reply-To", () => {
		const t = staffReplyThreading({
			caseNumber: 42,
			subject: "New reply on your support case",
			threadIds: ["first@example.com", "reply-1@mail.example.com"],
			uuid: "0f8f5a4e-1111-2222-3333-444455556666",
		});
		expect(t.emailMessageId).toBe("0f8f5a4e-1111-2222-3333-444455556666@alethialabs.io");
		expect(t.headers).toEqual({
			References:
				"<first@example.com> <reply-1@mail.example.com> <0f8f5a4e-1111-2222-3333-444455556666@alethialabs.io>",
			"In-Reply-To": "<reply-1@mail.example.com>",
		});
		expect(t.subject).toBe("[CASE-000042] New reply on your support case");
	});

	it("keeps an existing token, and drops the oldest ids to stay inside SES's header limit", () => {
		const ids = Array.from({ length: 20 }, (_, i) => `${"x".repeat(60)}-${i}@example.com`);
		const t = staffReplyThreading({ caseNumber: 7, subject: "[CASE-000007] Re: x", threadIds: ids, uuid: "u" });
		expect(t.subject).toBe("[CASE-000007] Re: x");
		expect(t.headers.References?.length).toBeLessThanOrEqual(995);
		expect(t.headers.References?.endsWith("<u@alethialabs.io>")).toBe(true);
		expect(t.headers["In-Reply-To"]).toBe(`<${ids[19]}>`);
		// The id the inbound side will look up is the one stored, in its normal form.
		expect(normaliseMessageId(`<${t.emailMessageId}>`)).toBe(t.emailMessageId);
	});

	it("is found by the inbound thread rule when a client answers it", () => {
		const t = staffReplyThreading({ caseNumber: 1, subject: "s", threadIds: [], uuid: "abc" });
		// A client's References = the reply's References + the Message-ID SES gave it.
		const candidates = threadCandidateIds({
			inReplyTo: "<0107018c-ses@eu-central-1.amazonses.com>",
			references: `${t.headers.References} <0107018c-ses@eu-central-1.amazonses.com>`,
		});
		expect(candidates).toContain(t.emailMessageId);
	});
});

describe("checkedHeaders — sendEmail's extra headers", () => {
	it("passes threading headers and refuses what SES sets itself or a folded value", () => {
		expect(checkedHeaders({ "In-Reply-To": "<a@b.c>" })).toEqual([{ name: "In-Reply-To", value: "<a@b.c>" }]);
		expect(() => checkedHeaders({ "Message-ID": "<a@b.c>" })).toThrow();
		expect(() => checkedHeaders({ "reply-to": "x@y.z" })).toThrow();
		expect(() => checkedHeaders({ References: "<a@b.c>\r\nBcc: victim@example.com" })).toThrow();
		expect(checkedHeaders(undefined)).toEqual([]);
	});
});
