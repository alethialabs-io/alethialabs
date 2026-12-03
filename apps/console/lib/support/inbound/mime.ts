// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ONE MIME parser of the inbound support-email path (MAIL-L4 #7251): raw RFC 5322 bytes from
// the SES bucket → `ParsedInboundMail`. Built on `postal-mime` — no runtime dependencies (the
// smallest supply-chain surface of the maintained parsers), its own TypeScript types, written by
// the author of the `nodemailer` the console already sends with, and with explicit limits on part
// count, nesting and header size, which is what a parser of hostile input needs. A message with only
// an HTML part is converted to text here ({@link htmlToPlainText}) — the body is stored and shown
// as text, so the conversion only has to drop markup, never to render it.
//
// The object is external input: a sender controls every byte. Nothing parsed here is trusted for
// identity — the From address only counts on a DMARC PASS (sender.ts) — and the body is stored as
// plain text, never rendered as HTML.

import PostalMime, { type Address, type Attachment } from "postal-mime";
import { normaliseMessageId } from "./message-id";
import type { InboundAttachment, ParsedInboundMail } from "./types";

/** Limits on the parse. A message past them is refused (`failed`), not partially stored. */
const PARSE_LIMITS = {
	maxNestingDepth: 32,
	maxPartCount: 500,
	maxHeadersSize: 512 * 1024,
	maxRfc822NestingDepth: 3,
	maxForwardedAddresses: 500,
} as const;

/** A support message body's cap — the same 10,000 characters a console reply may carry. */
export const MAX_INBOUND_BODY_CHARS = 10_000;

/** What a message with no readable text body is stored as. */
export const EMPTY_BODY = "(no text content)";

/** The first mailbox address in a parsed `From:` (a group's first member), or "". */
function firstAddress(from: Address | undefined): string {
	if (!from) return "";
	if (from.address !== undefined) return from.address;
	return from.group[0]?.address ?? "";
}

/** An attachment's bytes as a Uint8Array, whatever form postal-mime returned them in. */
function attachmentBytes(a: Attachment): Uint8Array {
	if (typeof a.content === "string") return new TextEncoder().encode(a.content);
	if (a.content instanceof Uint8Array) return a.content;
	return new Uint8Array(a.content);
}

/** The few named entities mail HTML actually uses; anything else stays as written. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** Decodes `&name;`, `&#nn;` and `&#xhh;` entities (invalid code points left as written). */
function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, ent: string) => {
		if (ent.startsWith("#")) {
			const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return NAMED_ENTITIES[ent.toLowerCase()] ?? whole;
	});
}

/** Elements whose content is never text. */
const SKIPPED_ELEMENTS: ReadonlySet<string> = new Set(["script", "style", "head", "title"]);

/** Elements whose end (or, for `br`, whose presence) is a line break. */
const BREAK_ELEMENTS: ReadonlySet<string> = new Set([
	"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table",
]);

/** At most this much HTML is converted; the stored body is capped far below it anyway. */
const MAX_HTML_CHARS = 1024 * 1024;

/**
 * Plain text from mail HTML in ONE forward pass (no backtracking regex over sender-controlled input):
 * script/style/head/title dropped with their content, `<br>` and block ends turned into line breaks,
 * every other tag and comment removed, entities decoded, blank runs collapsed.
 */
export function htmlToPlainText(input: string): string {
	const html = input.slice(0, MAX_HTML_CHARS);
	const lower = html.toLowerCase();
	let out = "";
	let i = 0;
	while (i < html.length) {
		const lt = html.indexOf("<", i);
		if (lt === -1) {
			out += html.slice(i);
			break;
		}
		out += html.slice(i, lt);
		if (lower.startsWith("<!--", lt)) {
			const close = lower.indexOf("-->", lt + 4);
			i = close === -1 ? html.length : close + 3;
			continue;
		}
		const gt = html.indexOf(">", lt + 1);
		if (gt === -1) break; // an unterminated tag: the rest is markup, not text
		const name = /^\/?\s*([a-z0-9]+)/.exec(lower.slice(lt + 1, Math.min(gt, lt + 20)))?.[1] ?? "";
		const closing = lower[lt + 1] === "/";
		i = gt + 1;
		if (!closing && SKIPPED_ELEMENTS.has(name)) {
			const end = lower.indexOf(`</${name}`, i);
			const endGt = end === -1 ? -1 : lower.indexOf(">", end);
			i = endGt === -1 ? html.length : endGt + 1;
			continue;
		}
		if (BREAK_ELEMENTS.has(name) && (closing || name === "br")) out += "\n";
	}
	return decodeEntities(out)
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** A first line of the quoted history most clients write under a reply. */
const QUOTE_HEADER: readonly RegExp[] = [
	/^On .{1,300}wrote:\s*$/,
	/^-{2,}\s*Original Message\s*-{2,}\s*$/i,
	/^_{8,}\s*$/,
	/^-{2,}\s*Forwarded message\s*-{2,}\s*$/i,
];

/**
 * The reply with its quoted history trimmed: everything from the first quote header (`On … wrote:`,
 * `-----Original Message-----`, an Outlook rule) is dropped, then trailing `>` lines and blank lines.
 * A message that is ALL quote keeps its full text — a forward with no note is still content.
 */
export function trimQuotedHistory(text: string): string {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	let end = lines.length;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.trim() ?? "";
		if (QUOTE_HEADER.some((re) => re.test(line))) {
			end = i;
			break;
		}
	}
	while (end > 0) {
		const line = lines[end - 1]?.trim() ?? "";
		if (line === "" || line.startsWith(">")) end--;
		else break;
	}
	const trimmed = lines.slice(0, end).join("\n").trim();
	return trimmed.length > 0 ? trimmed : text.trim();
}

/** A body cut to {@link MAX_INBOUND_BODY_CHARS} code points, with a marker when it was cut. */
function capBody(text: string): string {
	const chars = Array.from(text);
	if (chars.length <= MAX_INBOUND_BODY_CHARS) return text;
	const marker = "\n\n[… truncated]";
	return chars.slice(0, MAX_INBOUND_BODY_CHARS - marker.length).join("") + marker;
}

/**
 * Parses raw MIME into the shape the thread rule and the writer read. Throws on a message the parser
 * refuses (a limit exceeded, malformed beyond recovery); the caller records that as `failed`.
 */
export async function parseInboundMime(raw: Uint8Array): Promise<ParsedInboundMail> {
	const email = await PostalMime.parse(raw, {
		...PARSE_LIMITS,
		attachmentEncoding: "arraybuffer",
	});
	const attachments: InboundAttachment[] = email.attachments.map((a) => {
		const content = attachmentBytes(a);
		return {
			fileName: a.filename ?? "attachment",
			contentType: a.mimeType,
			sizeBytes: content.byteLength,
			content,
		};
	});
	const source = email.text?.trim() ? email.text : htmlToPlainText(email.html ?? "");
	const text = trimQuotedHistory(source);
	return {
		from: firstAddress(email.from),
		subject: email.subject,
		rfcMessageId: email.messageId ? normaliseMessageId(email.messageId) : null,
		inReplyTo: email.inReplyTo,
		references: email.references,
		text: capBody(text.length > 0 ? text : EMPTY_BODY),
		attachments,
	};
}
