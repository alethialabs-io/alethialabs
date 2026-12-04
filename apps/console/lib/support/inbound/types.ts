// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ports the inbound support-email path is written against (MAIL-S2 #7249). MAIL-L4 implements
// them — the S3 reader as `alethia-support-inbound-reader`, the directory over getServiceDb() — and
// the route and the reconcile sweep drive the pure functions beside this file through them. Kept as
// interfaces so the thread rule is tested without a database or a bucket.

import type { SupportCaseStatus } from "@repo/support/enums";

/** The fields of a support case the thread rule reads. */
export interface InboundCaseRef {
	id: string;
	caseNumber: number;
	userId: string;
	orgId: string | null;
	status: SupportCaseStatus;
}

/** A console user resolved from an authenticated `From:` address by a verified email. */
export interface InboundSender {
	userId: string;
	/** Every org the user is a member of; a case in one of them is one they may reply to. */
	orgIds: readonly string[];
}

/** Lookups the thread rule needs. Implemented by MAIL-L4 over the service-role DB. */
export interface SupportInboundDirectory {
	/**
	 * The user whose VERIFIED email equals `address` (already in `normaliseSenderAddress` form:
	 * local part exact, domain lower-case), or null. Never called for an unauthenticated sender.
	 */
	resolveSender(address: string): Promise<InboundSender | null>;
	/** The cases holding a `support_messages.email_message_id` in `ids`, keyed by that id. */
	casesByEmailMessageId(
		ids: readonly string[],
	): Promise<ReadonlyMap<string, InboundCaseRef>>;
	/** The case with this `case_number`, or null. */
	caseByNumber(caseNumber: number): Promise<InboundCaseRef | null>;
}

/** A raw MIME object as the reader returns it: its size first, then the stream. */
export interface InboundObject {
	/** S3 `ContentLength`, checked against MAX_INBOUND_OBJECT_BYTES BEFORE the body is read. */
	contentLength: number;
	body: AsyncIterable<Uint8Array>;
}

/** One key the reconcile sweep found under the prefix. */
export interface InboundObjectListing {
	key: string;
	lastModified: Date;
}

/**
 * The read-only bucket access. Implemented by MAIL-L4 with `s3:GetObject` / `s3:ListBucket` under
 * the prefix — the reader key, never the SES sending key.
 */
export interface SupportInboundObjectStore {
	/** The object at `key`, or null when it no longer exists (expired after 30 days). */
	getObject(key: string): Promise<InboundObject | null>;
	/** Every object under `prefix`; the sweep filters age, the setup probe and known keys. */
	listObjects(prefix: string): AsyncIterable<InboundObjectListing>;
}

/** One attachment of a parsed inbound email. */
export interface InboundAttachment {
	fileName: string;
	contentType: string;
	sizeBytes: number;
	content: Uint8Array;
}

/** What the MIME parser (MAIL-L4's one library in this directory) hands to the thread rule. */
export interface ParsedInboundMail {
	/** The `From:` address, as written. */
	from: string;
	subject: string | undefined;
	/** The normalised `Message-ID`, or null when the sender set none. */
	rfcMessageId: string | null;
	inReplyTo: string | readonly string[] | undefined;
	references: string | readonly string[] | undefined;
	/** The text part (or HTML converted to text), quoted history trimmed. */
	text: string;
	attachments: InboundAttachment[];
}
