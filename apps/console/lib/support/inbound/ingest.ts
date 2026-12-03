// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One inbound support email, end to end (MAIL-L4 #7251; contract #7249 §2–§5). Both callers drive
// this: the webhook route with the SES verdicts of a verified notification, and the reconcile sweep
// with none (`SWEPT_VERDICTS`, so the sender is never authenticated).
//
// Idempotency is the SES messageId. The ledger row is inserted `ON CONFLICT (ses_message_id) DO
// NOTHING` as the FIRST write of the transaction that also writes the case, the message and the
// attachment rows — so either all of it lands with a terminal status, or none of it does and SNS
// retries. A second delivery finds the row and does nothing.
//
// One exception, and why: a message the sweep took before its notification arrived is `unmatched`
// with reason `no_notification` — unauthenticated only for lack of verdicts. When the (still fresh,
// signature-verified) notification then arrives, it may claim that row once, by a conditional update,
// and process it with the real verdicts. Nothing else ever re-processes a ledgered message.
//
// Errors: a transient failure (S3, the database) THROWS, so the route answers 5xx and SNS retries.
// A permanent one (oversized, unparseable, spam/virus FAIL) is recorded as a terminal row.

import { and, eq, inArray, sql } from "drizzle-orm";
import {
	MAX_ATTACHMENT_BYTES,
	resolveAttachmentType,
} from "@/components/support/attachment-policy";
import type { Db, Tx } from "@/lib/db";
import { randomUuid } from "@/lib/random-id";
import {
	supportCaseAttachments,
	supportCases,
	supportInboundEmails,
	supportMessages,
} from "@/lib/db/schema";
import type { SupportInboundStatus } from "@/lib/db/schema/enums";
import {
	assertTransition,
	nextStatusAfterCustomerReply,
} from "@/lib/support/case-status";
import type { SupportInboundVerdicts } from "@/types/jsonb.types";
import { MAX_INBOUND_OBJECT_BYTES } from "./envelope";
import { parseInboundMime } from "./mime";
import { InboundObjectTooLargeError, readObjectBytes } from "./s3-store";
import { assessInboundTrust, normaliseInboundSubject } from "./sender";
import { matchInboundThread, type ThreadMatch } from "./thread-match";
import type {
	InboundAttachment,
	ParsedInboundMail,
	SupportInboundDirectory,
	SupportInboundObjectStore,
} from "./types";

/** At most this many attachments of one email are stored; the rest are dropped (and counted). */
export const MAX_INBOUND_ATTACHMENTS = 10;

/** The ledger reason of a swept message: unauthenticated only because it had no notification. */
export const NO_NOTIFICATION_REASON = "no_notification";

/** Where attachment bytes go — the support-attachments bucket in production. */
export interface InboundAttachmentSink {
	put(key: string, body: Uint8Array, contentType: string): Promise<void>;
	del(key: string): Promise<void>;
}

/** What happened, for the route's log line and the sweep's counts. Never carries mail content. */
export interface InboundIngestOutcome {
	/** `duplicate` = the ledger already held this message; nothing was written. */
	status: Exclude<SupportInboundStatus, "received"> | "duplicate";
	reason?: string;
	caseId?: string;
	caseNumber?: number;
	/** Attachments not stored (type not on the allowlist, too large, over the count). */
	droppedAttachments?: number;
}

/** A case event for the staff notifier, fired after commit. */
export interface InboundCaseEvent {
	kind: "case_created" | "threaded";
	caseId: string;
	caseNumber: number;
	subject: string;
	severity: string;
	orgId: string;
}

/** The ports one ingest runs against. */
export interface InboundIngestDeps {
	db: Db;
	store: SupportInboundObjectStore;
	directory: SupportInboundDirectory;
	attachments: InboundAttachmentSink;
	/** Best-effort staff notification after commit; its failure never fails the ingest. */
	notify?: (event: InboundCaseEvent) => Promise<void>;
	newId?: () => string;
}

/** One message to ingest. `key` is derived from the configuration, never from a notification. */
export interface InboundMessageInput {
	sesMessageId: string;
	key: string;
	receivedAt: Date;
	verdicts: SupportInboundVerdicts;
	/** The sender as the notification named it, for a row written before the MIME is parsed. */
	fromHint: string;
	source: "notification" | "sweep";
}

/** Thrown when the object a notification names is not in the bucket — transient (5xx, retried). */
export class InboundObjectMissingError extends Error {
	constructor() {
		super("support-inbound: the notified object is not in the bucket");
		this.name = "InboundObjectMissingError";
	}
}

/** An attachment ready to upload, with its pre-generated id and storage key. */
interface PlannedAttachment {
	id: string;
	key: string;
	fileName: string;
	contentType: string;
	sizeBytes: number;
	content: Uint8Array;
}

/** Collapses a filename to a path-safe storage segment (as the console upload route does). */
function safeName(name: string): string {
	return name.replace(/[^\w.-]+/g, "_").slice(0, 200) || "file";
}

/**
 * The attachments that may be stored under the console's ONE attachment policy — same allowlist and
 * size cap as a console upload — capped at {@link MAX_INBOUND_ATTACHMENTS}.
 */
export function admitAttachments(
	attachments: readonly InboundAttachment[],
): { admitted: InboundAttachment[]; dropped: number } {
	const admitted: InboundAttachment[] = [];
	for (const a of attachments) {
		if (admitted.length >= MAX_INBOUND_ATTACHMENTS) break;
		if (a.sizeBytes <= 0 || a.sizeBytes > MAX_ATTACHMENT_BYTES) continue;
		const type = resolveAttachmentType(a.fileName, a.contentType);
		if (type === null) continue;
		admitted.push({ ...a, contentType: type });
	}
	return { admitted, dropped: attachments.length - admitted.length };
}

/** How the ledger row is claimed: a fresh insert, or the one-time upgrade of a swept row. */
type Claim = "insert" | "upgrade";

/**
 * Claims the ledger row inside `tx`: inserts it `ON CONFLICT DO NOTHING`, or (upgrade) flips a swept
 * `no_notification` row back to `received` with the real verdicts. False = someone else has it.
 */
async function claimLedger(
	tx: Tx,
	claim: Claim,
	input: InboundMessageInput,
	row: { fromAddress: string; rfcMessageId: string | null; subject: string | null },
): Promise<boolean> {
	if (claim === "upgrade") {
		const updated = await tx
			.update(supportInboundEmails)
			.set({
				status: "received",
				reason: null,
				verdicts: input.verdicts,
				from_address: row.fromAddress,
				rfc_message_id: row.rfcMessageId,
				subject: row.subject,
			})
			.where(
				and(
					eq(supportInboundEmails.ses_message_id, input.sesMessageId),
					eq(supportInboundEmails.status, "unmatched"),
					eq(supportInboundEmails.reason, NO_NOTIFICATION_REASON),
				),
			)
			.returning({ id: supportInboundEmails.id });
		return updated.length > 0;
	}
	const inserted = await tx
		.insert(supportInboundEmails)
		.values({
			ses_message_id: input.sesMessageId,
			s3_key: input.key,
			rfc_message_id: row.rfcMessageId,
			from_address: row.fromAddress,
			subject: row.subject,
			received_at: input.receivedAt,
			verdicts: input.verdicts,
			status: "received",
		})
		.onConflictDoNothing({ target: supportInboundEmails.ses_message_id })
		.returning({ id: supportInboundEmails.id });
	return inserted.length > 0;
}

/** Moves the claimed ledger row to its terminal status. */
async function finishLedger(
	tx: Tx,
	sesMessageId: string,
	fields: {
		status: Exclude<SupportInboundStatus, "received">;
		reason?: string | null;
		caseId?: string | null;
		messageId?: string | null;
	},
): Promise<void> {
	await tx
		.update(supportInboundEmails)
		.set({
			status: fields.status,
			reason: fields.reason ?? null,
			case_id: fields.caseId ?? null,
			support_message_id: fields.messageId ?? null,
			processed_at: sql`now()`,
		})
		.where(eq(supportInboundEmails.ses_message_id, sesMessageId));
}

/** Writes a terminal row with no case (rejected / failed / unmatched); false on a duplicate. */
async function recordWithoutCase(
	db: Db,
	claim: Claim,
	input: InboundMessageInput,
	row: { fromAddress: string; rfcMessageId: string | null; subject: string | null },
	status: "rejected" | "failed" | "unmatched",
	reason: string,
): Promise<boolean> {
	return db.transaction(async (tx) => {
		if (!(await claimLedger(tx, claim, input, row))) return false;
		await finishLedger(tx, input.sesMessageId, { status, reason });
		return true;
	});
}

/** Abandons an unread object body so its connection is released. */
async function discard(body: AsyncIterable<Uint8Array>): Promise<void> {
	await body[Symbol.asyncIterator]().return?.();
}

/** A header value cut to RFC 5322's line length, for the ledger's `subject`. */
function ledgerSubject(subject: string | undefined): string | null {
	if (subject === undefined) return null;
	return subject.slice(0, 998);
}

/**
 * The RFC Message-ID to store on the new support message, or null when another message already holds
 * it — a sender that reuses ids must not make the partial unique index fail the whole transaction.
 */
async function freeEmailMessageId(tx: Tx, id: string | null): Promise<string | null> {
	if (id === null) return null;
	const [taken] = await tx
		.select({ id: supportMessages.id })
		.from(supportMessages)
		.where(eq(supportMessages.email_message_id, id))
		.limit(1);
	return taken ? null : id;
}

/** Writes the case side of an `append` or `new_case` match, in `tx`. */
async function writeCase(
	tx: Tx,
	match: Extract<ThreadMatch, { kind: "append" | "new_case" }>,
	mail: ParsedInboundMail,
	ids: { caseId: string; orgId: string },
	attachments: readonly PlannedAttachment[],
): Promise<{ messageId: string; caseNumber: number; subject: string; severity: string }> {
	const userId = match.sender.userId;
	let caseNumber: number;
	let subject: string;
	let severity: string;
	if (match.kind === "new_case") {
		subject = normaliseInboundSubject(mail.subject);
		const [created] = await tx
			.insert(supportCases)
			.values({
				id: ids.caseId,
				user_id: userId,
				org_id: ids.orgId,
				type: "general",
				category: "other",
				severity: "normal",
				status: "open",
				subject,
				context:
					match.previousCase === null
						? {}
						: { previousCaseNumber: match.previousCase.caseNumber },
				contact: { notifyEmail: mail.from, channel: "email" },
				last_author_type: "customer",
			})
			.returning({ caseNumber: supportCases.case_number });
		if (!created) throw new Error("support-inbound: case insert returned nothing");
		caseNumber = created.caseNumber;
		severity = "normal";
	} else {
		// Re-read under a row lock: the status may have moved since the thread rule read it.
		const [current] = await tx
			.select({
				status: supportCases.status,
				subject: supportCases.subject,
				severity: supportCases.severity,
				caseNumber: supportCases.case_number,
			})
			.from(supportCases)
			.where(eq(supportCases.id, ids.caseId))
			.for("update")
			.limit(1);
		if (!current) throw new Error("support-inbound: matched case disappeared");
		const next = nextStatusAfterCustomerReply(current.status);
		assertTransition(current.status, next);
		await tx
			.update(supportCases)
			.set({
				status: next,
				last_message_at: sql`now()`,
				last_author_type: "customer",
				updated_at: sql`now()`,
			})
			.where(eq(supportCases.id, ids.caseId));
		caseNumber = current.caseNumber;
		subject = current.subject;
		severity = current.severity;
	}

	const [message] = await tx
		.insert(supportMessages)
		.values({
			case_id: ids.caseId,
			author_type: "customer",
			author_id: userId,
			author_name: mail.from,
			body: mail.text,
			email_message_id: await freeEmailMessageId(tx, mail.rfcMessageId),
		})
		.returning({ id: supportMessages.id });
	if (!message) throw new Error("support-inbound: message insert returned nothing");

	if (attachments.length > 0) {
		await tx.insert(supportCaseAttachments).values(
			attachments.map((a) => ({
				id: a.id,
				case_id: ids.caseId,
				message_id: message.id,
				uploaded_by: userId,
				file_name: a.fileName,
				content_type: a.contentType,
				size_bytes: a.sizeBytes,
				storage_key: a.key,
			})),
		);
	}
	return { messageId: message.id, caseNumber, subject, severity };
}

/** Whether the ledger already holds this message, and whether a notification may upgrade it. */
async function existingClaim(
	db: Db,
	input: InboundMessageInput,
): Promise<Claim | "duplicate"> {
	const [row] = await db
		.select({ status: supportInboundEmails.status, reason: supportInboundEmails.reason })
		.from(supportInboundEmails)
		.where(eq(supportInboundEmails.ses_message_id, input.sesMessageId))
		.limit(1);
	if (!row) return "insert";
	if (
		input.source === "notification" &&
		row.status === "unmatched" &&
		row.reason === NO_NOTIFICATION_REASON
	) {
		return "upgrade";
	}
	return "duplicate";
}

/**
 * Ingests one inbound support email. Returns what happened; throws on a transient failure so the
 * caller can retry (the route answers 5xx, the sweep tries again next tick).
 */
export async function ingestInboundEmail(
	deps: InboundIngestDeps,
	input: InboundMessageInput,
): Promise<InboundIngestOutcome> {
	const newId = deps.newId ?? randomUuid;
	const claim = await existingClaim(deps.db, input);
	if (claim === "duplicate") return { status: "duplicate" };

	const hint = { fromAddress: input.fromHint, rfcMessageId: null, subject: null };
	const duplicate: InboundIngestOutcome = { status: "duplicate" };

	// Spam / virus FAIL: nothing is fetched, nothing created, nothing sent (no backscatter).
	const trust = assessInboundTrust(input.verdicts);
	if (trust.kind === "reject") {
		const wrote = await recordWithoutCase(deps.db, claim, input, hint, "rejected", trust.reason);
		return wrote ? { status: "rejected", reason: trust.reason } : duplicate;
	}

	const object = await deps.store.getObject(input.key);
	if (object === null) throw new InboundObjectMissingError();
	if (object.contentLength > MAX_INBOUND_OBJECT_BYTES) {
		await discard(object.body);
		const wrote = await recordWithoutCase(deps.db, claim, input, hint, "rejected", "too_large");
		return wrote ? { status: "rejected", reason: "too_large" } : duplicate;
	}

	let mail: ParsedInboundMail;
	try {
		mail = await parseInboundMime(await readObjectBytes(object, MAX_INBOUND_OBJECT_BYTES));
	} catch (err) {
		if (err instanceof InboundObjectTooLargeError) {
			const wrote = await recordWithoutCase(deps.db, claim, input, hint, "rejected", "too_large");
			return wrote ? { status: "rejected", reason: "too_large" } : duplicate;
		}
		const wrote = await recordWithoutCase(deps.db, claim, input, hint, "failed", "mime_unparseable");
		return wrote ? { status: "failed", reason: "mime_unparseable" } : duplicate;
	}

	const row = {
		fromAddress: mail.from || input.fromHint,
		rfcMessageId: mail.rfcMessageId,
		subject: ledgerSubject(mail.subject),
	};
	const match = await matchInboundThread(deps.directory, {
		authenticated: trust.authenticated,
		from: mail.from,
		subject: mail.subject,
		inReplyTo: mail.inReplyTo,
		references: mail.references,
	});

	if (match.kind === "unmatched") {
		const reason = input.source === "sweep" ? NO_NOTIFICATION_REASON : match.reason;
		const wrote = await recordWithoutCase(deps.db, claim, input, row, "unmatched", reason);
		return wrote ? { status: "unmatched", reason } : duplicate;
	}

	// Every id is known before the transaction, so attachments upload first and their rows land in
	// the same transaction as the case. A duplicate discovered at claim time deletes the uploads.
	const caseId = match.kind === "append" ? match.case.id : newId();
	const orgId =
		match.kind === "append"
			? (match.case.orgId ?? match.case.userId)
			: match.sender.userId; // the sender's personal scope (orgId === userId)
	const { admitted, dropped } = admitAttachments(mail.attachments);
	const planned: PlannedAttachment[] = admitted.map((a) => {
		const id = newId();
		return {
			id,
			key: `support/${orgId}/${caseId}/${id}/${safeName(a.fileName)}`,
			fileName: a.fileName,
			contentType: a.contentType,
			sizeBytes: a.sizeBytes,
			content: a.content,
		};
	});
	const uploaded: string[] = [];
	const cleanUp = async (): Promise<void> => {
		await Promise.allSettled(uploaded.map((key) => deps.attachments.del(key)));
	};
	try {
		for (const a of planned) {
			await deps.attachments.put(a.key, a.content, a.contentType);
			uploaded.push(a.key);
		}
	} catch (err) {
		await cleanUp();
		throw err;
	}

	let written: Awaited<ReturnType<typeof writeCase>> | null;
	try {
		written = await deps.db.transaction(async (tx) => {
			if (!(await claimLedger(tx, claim, input, row))) return null;
			const out = await writeCase(tx, match, mail, { caseId, orgId }, planned);
			await finishLedger(tx, input.sesMessageId, {
				status: match.kind === "append" ? "threaded" : "case_created",
				reason: dropped > 0 ? `attachments_dropped:${dropped}` : null,
				caseId,
				messageId: out.messageId,
			});
			return out;
		});
	} catch (err) {
		await cleanUp();
		throw err;
	}
	if (written === null) {
		await cleanUp();
		return duplicate;
	}

	const status = match.kind === "append" ? "threaded" : "case_created";
	if (deps.notify) {
		await deps
			.notify({
				kind: status,
				caseId,
				caseNumber: written.caseNumber,
				subject: written.subject,
				severity: written.severity,
				orgId,
			})
			.catch(() => undefined);
	}
	return {
		status,
		caseId,
		caseNumber: written.caseNumber,
		...(dropped > 0 ? { droppedAttachments: dropped } : {}),
	};
}

/** The SES message ids among `ids` the ledger already holds — the sweep's skip set. */
export async function ledgeredMessageIds(
	db: Db,
	ids: readonly string[],
): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const rows = await db
		.select({ id: supportInboundEmails.ses_message_id })
		.from(supportInboundEmails)
		.where(inArray(supportInboundEmails.ses_message_id, [...ids]));
	return new Set(rows.map((r) => r.id));
}
