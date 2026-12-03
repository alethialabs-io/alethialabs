// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One shadow experiment (design 2026-12-03 §3.4): the hosted package, registered as the shadow
// candidate, computes the document the built-in issuer (the control) has issued, through a recording
// core that cannot write (recording-core.ts), and the result is compared with what was issued.
//
// TWO KINDS, ONE COMPARISON. A фактура experiment calls the candidate's `issueForPaidInvoice` with the
// paid-invoice source. A credit-note experiment calls its `issueForRefund` with ONE refund (its id and
// the Stripe refund object), so it issues exactly the one credit note being compared; a whole-charge
// event is split into its refunds first (`runCreditNoteShadowExperiments`). Before a credit-note
// experiment runs, the фактура it corrects and the credit notes issued against that фактура before it
// are read from the database once, and handed to the recording core as the state the live issuer saw
// (recording-core.ts, CreditNoteState). Both kinds then go through the same comparison below.
//
// COMPARED, with no ignore list (exit criterion E0):
//   · the ROW: every column of the row the candidate's insert would have made (with its PDF attach
//     applied) against the live row. The id and creation time are the live row's by construction, so
//     every other column is the candidate's own: number, dates, the full snapshot, the e-shop
//     columns, the VIES evidence, the PDF key and the PDF's SHA-256 as recorded at attach.
//   · the PDF: the SHA-256 of the bytes the candidate stored against the SHA-256 of the STORED
//     ORIGINAL (read from object storage, not re-rendered) and the one recorded on the live row.
//   · the candidate's own outcome: it must issue (a фактура: an `ok` outcome; a credit note: no throw,
//     and the one insert above).
// Any refused call (a write, a Stripe write, a store method outside the invoice path) is an error.
//
// EVIDENCE: one JSON record per experiment, under `shadow/<yyyy-mm-dd>/<number>-<mode>-<iso>-<rand>.json`
// in the invoice-PDF bucket. The storage wrapper has no conditional put, so a key is never reused by
// construction: the start instant to the millisecond plus a random suffix. A record holds field NAMES
// and SHA-256 hashes of values, never the values: the snapshot names the buyer, their address and VAT
// number, and the Stripe invoice is not copied either (only its hash, as the input hash).
//
// It NEVER throws and never touches the live outcome: every failure becomes an `error` record. A
// mismatch, an error or a timeout pages the operator through the control side's real alertOperator.

import { randomBytes } from "node:crypto";
import type { InvoiceDocumentPort, PaidInvoiceSource, RefundSource } from "@alethia/billing-api";
import type { ShadowCandidateInfo } from "@/lib/billing/invoice-documents";
import type { OperatorAlert } from "@/lib/billing/operator-alert";
import type { Factura, FacturaInsert } from "@/lib/db/schema";
import {
	type CreditNoteState,
	candidateRow,
	emptyRecording,
	issueInstant,
	recordingCore,
	runWithShadowCore,
	type ShadowReads,
	type ShadowRecorder,
	sha256Hex,
} from "./recording-core";

/** Why the experiment ran: after a live issuance, a replay of an issued document, or the E1 self-test. */
export type ShadowMode = "live" | "replay" | "self-test";

/** How the experiment ended. */
export type ShadowOutcome = "match" | "mismatch" | "error" | "timeout";

/** Which kind of document an experiment reproduces: the factura table's `kind`. */
export type ShadowDocumentKind = "invoice" | "credit_note";

/** One differing field: its path, and the SHA-256 of each side's canonical JSON (null when absent). */
export interface ShadowFieldDiff {
	field: string;
	live: string | null;
	candidate: string | null;
}

/** The record an experiment leaves in object storage. */
export interface ShadowEvidence {
	/** The record format: 2 added `kind`, `providerRefundId` and `creditNoteInputs`. */
	schema: 2;
	mode: ShadowMode;
	kind: ShadowDocumentKind;
	outcome: ShadowOutcome;
	/** The live document's number, or null when it could not be read. */
	number: string | null;
	/** The provider invoice the document is for (a Stripe id, no personal data); null when not yet known. */
	providerInvoiceId: string | null;
	/** For a credit note, the provider refund it documents (a Stripe id); null for a фактура. */
	providerRefundId: string | null;
	/**
	 * For a credit note, the passed-in state by document NUMBER: the фактура it corrects and the credit
	 * notes against it issued before it. Their content is in `inputSha256`. Null for a фактура.
	 */
	creditNoteInputs: { original: string; prior: string[] } | null;
	startedAt: string;
	durationMs: number;
	/** The console commit that ran the control (`ALETHIA_SOURCE_COMMIT`), when known. */
	consoleCommit: string | null;
	candidate: ShadowCandidateInfo;
	/**
	 * SHA-256 of the canonical JSON of every input the candidate was given: the provider source (paid
	 * invoice, or refund) and, for a credit note, the original and prior rows.
	 */
	inputSha256: string;
	/** The candidate's own outcome: issued, or the reason it gave (never its detail text). */
	candidateOutcome: { ok: boolean; reason: string | null } | null;
	/** Every row field that differs (empty on a match). */
	fieldDiff: ShadowFieldDiff[];
	pdf: {
		/** The PDF the candidate stored. */
		candidateSha256: string | null;
		/** The PDF in object storage under the live row's key. */
		storedSha256: string | null;
		/** The SHA-256 the live row recorded at issue. */
		recordedSha256: string | null;
	};
	/** Calls the recording core refused. */
	refused: string[];
	/** Operator pages the candidate raised (titles only; recorded, never sent). */
	candidateAlerts: string[];
	/** Why the experiment could not compare, for `error` and `timeout`. */
	error: string | null;
	/** Whether this experiment paged the operator (it does on a mismatch, an error or a timeout). */
	alerted: boolean;
	/** Whether that page was queued to a channel (false when no alert org, rule or channel took it). */
	alertQueued: boolean | null;
}

/** A deliberate change to the candidate's output, for the E1 self-test only. */
export interface ShadowTamper {
	/** Changes the recorded insert before it is compared. */
	insert?: (insert: FacturaInsert) => FacturaInsert;
	/** Changes the stored PDF bytes before they are hashed. */
	pdf?: (bytes: Uint8Array) => Uint8Array;
}

/** Everything an experiment reads or writes outside itself, replaceable in tests. */
export interface ShadowExperimentDeps {
	/** The candidate's port and what built it (the shadow slot). */
	candidate: { port: InvoiceDocumentPort; info: ShadowCandidateInfo };
	/** The live фактура for a provider invoice (dbFacturaStore.findIssued). */
	findLive(providerInvoiceId: string): Promise<Factura | null>;
	/** The live credit note for a provider refund (dbCreditNoteStore.findCreditNote). */
	findLiveCreditNote(providerRefundId: string): Promise<Factura | null>;
	/** The state a live credit note was issued against: its original and the credit notes before it. */
	creditNoteState(live: Factura): Promise<CreditNoteState>;
	/** A charge's refunds, read-only (`refunds.list`): splits a whole-charge refund event into refunds. */
	refundsOfCharge(providerChargeId: string): Promise<unknown[]>;
	/** The real, read-only reads the recording core makes. */
	reads: ShadowReads;
	/** Writes one evidence record. */
	putEvidence(key: string, body: Uint8Array): Promise<void>;
	/** Pages the operator (core's alertOperator). Resolves whether a delivery was queued. */
	alert(alert: OperatorAlert): Promise<boolean>;
	/** The clock that stamps the record and measures the duration (never the candidate's clock). */
	clock(): Date;
	/** How long the candidate may take. */
	timeoutMs: number;
}

/** The default limit on one experiment. */
export const SHADOW_TIMEOUT_MS = 60_000;

/** A value as canonical JSON: keys sorted, `undefined` dropped, dates as ISO strings. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(normalise(value));
}

/** The JSON-equivalent of `value` with object keys sorted, so equal data serialises equally. */
function normalise(value: unknown): unknown {
	if (value instanceof Date) return value.toISOString();
	if (value instanceof Uint8Array) return { sha256: sha256Hex(value) };
	if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : normalise(v)));
	if (typeof value === "object" && value !== null) {
		const out: { [key: string]: unknown } = {};
		for (const key of Object.keys(value).sort()) {
			const v: unknown = Reflect.get(value, key);
			if (v !== undefined) out[key] = normalise(v);
		}
		return out;
	}
	return value;
}

/** Whether `value` is a plain (non-array, non-null) JSON object after normalising. */
function isObject(value: unknown): value is { [key: string]: unknown } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The SHA-256 of a value's canonical JSON, or null when it is absent. */
function hashOf(value: unknown): string | null {
	return value === undefined ? null : sha256Hex(canonicalJson(value));
}

/**
 * The leaf paths at which two values differ, compared as canonical JSON. Objects are walked key by
 * key over the union of both sides' keys (a key one side lacks is a difference); anything else,
 * arrays included, is compared whole at its path.
 */
export function diffFields(live: unknown, candidate: unknown, path = ""): ShadowFieldDiff[] {
	const a = normalise(live);
	const b = normalise(candidate);
	if (isObject(a) && isObject(b)) {
		const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
		return keys.flatMap((key) => diffFields(a[key], b[key], path ? `${path}.${key}` : key));
	}
	if (canonicalJson(a) === canonicalJson(b)) return [];
	return [{ field: path || "(value)", live: hashOf(a), candidate: hashOf(b) }];
}

/** Resolves to "timeout" after `ms`, so a race can tell a hung candidate from a finished one. */
function timeoutAfter(ms: number): { promise: Promise<"timeout">; cancel: () => void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const promise = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), ms);
	});
	return { promise, cancel: () => clearTimeout(timer) };
}

/** A short text for an unknown error. */
function errorText(err: unknown): string {
	const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
	return text.slice(0, 500);
}

/** What names an experiment's document before its number is known: the refund, else the invoice. */
function subjectOf(e: Pick<ShadowEvidence, "number" | "providerInvoiceId" | "providerRefundId">): string {
	return e.number ?? e.providerRefundId ?? e.providerInvoiceId ?? "(unknown)";
}

/** The evidence key: day, number, mode, start instant and a random suffix, so no key is ever reused. */
function evidenceKey(e: Pick<ShadowEvidence, "startedAt" | "number" | "providerInvoiceId" | "providerRefundId" | "mode">): string {
	const day = e.startedAt.slice(0, 10);
	const name = subjectOf(e);
	return `shadow/${day}/${name}-${e.mode}-${e.startedAt}-${randomBytes(4).toString("hex")}.json`;
}

/** What the comparison concluded, before the record is stamped and stored. */
interface Comparison {
	outcome: ShadowOutcome;
	fieldDiff: ShadowFieldDiff[];
	pdf: ShadowEvidence["pdf"];
	error: string | null;
}

/** Compares what the candidate recorded with the live row and the stored original PDF. */
async function compare(
	live: Factura,
	rec: ShadowRecorder,
	result: { ok: boolean; reason: string | null },
	reads: ShadowReads,
	tamper: ShadowTamper,
): Promise<Comparison> {
	const recorded = rec.recording;
	const storedPdf = live.pdfKey ? await reads.getObject(live.pdfKey) : null;
	const pdf: ShadowEvidence["pdf"] = {
		candidateSha256: null,
		storedSha256: storedPdf ? sha256Hex(storedPdf) : null,
		recordedSha256: live.pdfSha256,
	};
	if (recorded.refused.length) {
		return { outcome: "error", fieldDiff: [], pdf, error: `the candidate made refused calls: ${recorded.refused.join(", ")}` };
	}
	if (!storedPdf) {
		return { outcome: "error", fieldDiff: [], pdf, error: "the live document's stored PDF could not be read, so there is nothing to compare with" };
	}
	const [first, ...more] = recorded.inserts;
	if (!first || more.length) {
		const fieldDiff = [{ field: "(inserts)", live: hashOf(1), candidate: hashOf(recorded.inserts.length) }];
		return { outcome: "mismatch", fieldDiff, pdf, error: null };
	}
	const insert = tamper.insert ? tamper.insert(first) : first;
	let row = candidateRow(insert, live);
	const attach = recorded.attaches.findLast((a) => a.id === live.id);
	if (attach) row = { ...row, pdfKey: attach.pdfKey, pdfSha256: attach.pdfSha256 };
	const put = attach ? recorded.puts.findLast((p) => p.key === attach.pdfKey) : undefined;
	if (put) pdf.candidateSha256 = sha256Hex(tamper.pdf ? tamper.pdf(Uint8Array.from(put.body)) : put.body);
	const fieldDiff = diffFields(live, row);
	if (!result.ok) fieldDiff.push({ field: "(candidate outcome)", live: hashOf("ok"), candidate: hashOf(result.reason) });
	const pdfMatches =
		pdf.candidateSha256 !== null && pdf.candidateSha256 === pdf.storedSha256 && pdf.storedSha256 === pdf.recordedSha256;
	return { outcome: fieldDiff.length === 0 && pdfMatches ? "match" : "mismatch", fieldDiff, pdf, error: null };
}

/** What one experiment reproduces: how to find the live document, and how to ask the candidate for it. */
interface Subject {
	kind: ShadowDocumentKind;
	providerInvoiceId: string | null;
	providerRefundId: string | null;
	/** The provider source the candidate is given. */
	source: PaidInvoiceSource | RefundSource;
	/** The live document and, for a credit note, the state it was issued against. Throws when there is none. */
	load(): Promise<{ live: Factura; creditNote?: CreditNoteState }>;
	/** Asks the candidate for the document; resolves to its own outcome. */
	call(port: InvoiceDocumentPort): Promise<{ ok: boolean; reason: string | null }>;
}

/**
 * Runs one experiment for a paid invoice whose фактура the control has issued, stores its evidence and
 * pages on anything but a match. Never throws; resolves to the record (also when it could not be stored).
 */
export function runShadowExperiment(
	src: PaidInvoiceSource,
	mode: ShadowMode,
	deps: ShadowExperimentDeps,
	tamper: ShadowTamper = {},
): Promise<ShadowEvidence> {
	return runExperiment(
		{
			kind: "invoice",
			providerInvoiceId: src.providerInvoiceId,
			providerRefundId: null,
			source: src,
			async load() {
				const live = await deps.findLive(src.providerInvoiceId);
				if (!live) throw new Error("no issued фактура for the provider invoice, so there is nothing to compare with");
				return { live };
			},
			async call(port) {
				const result = await port.issueForPaidInvoice(src);
				return { ok: result.ok, reason: result.ok ? null : result.reason };
			},
		},
		mode,
		deps,
		tamper,
	);
}

/**
 * Runs one experiment for ONE refund whose credit note the control has issued (`src.providerRefundId`
 * set, `src.raw` the Stripe refund), stores its evidence and pages on anything but a match. Never
 * throws; a source that names no single refund is an `error` record.
 */
export function runCreditNoteShadowExperiment(
	src: RefundSource,
	mode: ShadowMode,
	deps: ShadowExperimentDeps,
	tamper: ShadowTamper = {},
): Promise<ShadowEvidence> {
	const refundId = src.providerRefundId ?? null;
	return runExperiment(
		{
			kind: "credit_note",
			providerInvoiceId: null,
			providerRefundId: refundId,
			source: src,
			async load() {
				if (!refundId) throw new Error("a credit-note experiment needs one refund, and the source names none");
				const live = await deps.findLiveCreditNote(refundId);
				if (!live) throw new Error("no issued credit note for the provider refund, so there is nothing to compare with");
				return { live, creditNote: await deps.creditNoteState(live) };
			},
			async call(port) {
				// The port's refund operation resolves to nothing: what it issued is what it recorded.
				await port.issueForRefund(src);
				return { ok: true, reason: null };
			},
		},
		mode,
		deps,
		tamper,
	);
}

/** Whether `raw` is a Stripe refund with an id (Stripe sets `object` on every object). */
function isRefundObject(raw: unknown): raw is { object: "refund"; id: string; charge?: unknown } {
	return (
		typeof raw === "object" &&
		raw !== null &&
		Reflect.get(raw, "object") === "refund" &&
		typeof Reflect.get(raw, "id") === "string"
	);
}

/**
 * The credit-note experiments for one refund event, as the live hook and replay give it: the one refund
 * of `charge.refund.updated`, or every refund of the charge for `charge.refunded` (read-only,
 * `deps.refundsOfCharge`). A refund the control issued no credit note for (not succeeded, or one it
 * refused and paged about) is skipped: there is nothing to compare. Never throws.
 */
export async function runCreditNoteShadowExperiments(
	src: RefundSource,
	mode: ShadowMode,
	deps: ShadowExperimentDeps,
): Promise<ShadowEvidence[]> {
	let refunds: RefundSource[];
	try {
		const raws = src.providerRefundId !== undefined ? [src.raw] : await deps.refundsOfCharge(src.providerChargeId);
		refunds = raws.filter(isRefundObject).map((raw) => ({ providerChargeId: src.providerChargeId, providerRefundId: raw.id, raw }));
	} catch (err) {
		deps.reads.log.error("[hosted-shadow] the refunds of a charge could not be read", { err, charge: src.providerChargeId });
		return [];
	}
	const out: ShadowEvidence[] = [];
	for (const refund of refunds) {
		const id = refund.providerRefundId ?? "";
		const live = await deps.findLiveCreditNote(id).catch(() => undefined);
		if (live === null) continue;
		// A failed lookup is not "nothing issued": the experiment re-reads it and records the error.
		out.push(await runCreditNoteShadowExperiment(refund, mode, deps));
	}
	return out;
}

/** Runs one experiment of either kind. Never throws; resolves to the record (also when it could not be stored). */
async function runExperiment(
	subject: Subject,
	mode: ShadowMode,
	deps: ShadowExperimentDeps,
	tamper: ShadowTamper,
): Promise<ShadowEvidence> {
	const started = deps.clock();
	const evidence: ShadowEvidence = {
		schema: 2,
		mode,
		kind: subject.kind,
		outcome: "error",
		number: null,
		providerInvoiceId: subject.providerInvoiceId,
		providerRefundId: subject.providerRefundId,
		creditNoteInputs: null,
		startedAt: started.toISOString(),
		durationMs: 0,
		consoleCommit: process.env.ALETHIA_SOURCE_COMMIT?.trim() || null,
		candidate: deps.candidate.info,
		inputSha256: sha256Hex(canonicalJson(subject.source)),
		candidateOutcome: null,
		fieldDiff: [],
		pdf: { candidateSha256: null, storedSha256: null, recordedSha256: null },
		refused: [],
		candidateAlerts: [],
		error: null,
		alerted: false,
		alertQueued: null,
	};
	let rec: ShadowRecorder | null = null;
	try {
		const { live, creditNote } = await subject.load();
		evidence.number = live.number;
		evidence.providerInvoiceId = live.stripeInvoiceId;
		if (creditNote) {
			evidence.creditNoteInputs = { original: creditNote.original.number, prior: creditNote.prior.map((r) => r.number) };
			evidence.inputSha256 = sha256Hex(canonicalJson({ source: subject.source, creditNote }));
		}
		const recorder: ShadowRecorder = {
			inputs: creditNote ? { live, now: issueInstant(live), creditNote } : { live, now: issueInstant(live) },
			reads: deps.reads,
			recording: emptyRecording(),
			closed: false,
		};
		rec = recorder;
		const timeout = timeoutAfter(deps.timeoutMs);
		const run = runWithShadowCore(recordingCore(recorder), () => subject.call(deps.candidate.port));
		const result = await Promise.race([run, timeout.promise]).finally(() => {
			timeout.cancel();
			recorder.closed = true;
		});
		if (result === "timeout") {
			// The candidate may still be running; the recorder is closed, so whatever it does next is refused.
			void run.catch(() => undefined);
			evidence.outcome = "timeout";
			evidence.error = `the candidate did not finish within ${deps.timeoutMs} ms`;
		} else {
			evidence.candidateOutcome = result;
			const compared = await compare(live, recorder, result, deps.reads, tamper);
			evidence.outcome = compared.outcome;
			evidence.fieldDiff = compared.fieldDiff;
			evidence.pdf = compared.pdf;
			evidence.error = compared.error;
		}
	} catch (err) {
		evidence.outcome = "error";
		evidence.error = errorText(err);
	}
	if (rec) {
		evidence.refused = [...rec.recording.refused];
		evidence.candidateAlerts = rec.recording.alerts.map((a) => a.title);
	}
	evidence.durationMs = Math.max(0, deps.clock().getTime() - started.getTime());
	return finish(evidence, deps);
}

/** Pages on anything but a match, then stores the record; a record that cannot be stored also pages. */
async function finish(evidence: ShadowEvidence, deps: ShadowExperimentDeps): Promise<ShadowEvidence> {
	const key = evidenceKey(evidence);
	const fields = evidence.fieldDiff.map((d) => d.field);
	const word = evidence.kind === "credit_note" ? "credit note" : "фактура";
	const provider =
		`Stripe invoice ${evidence.providerInvoiceId ?? "(unknown)"}` +
		(evidence.providerRefundId ? `, refund ${evidence.providerRefundId}` : "");
	if (evidence.outcome !== "match") {
		evidence.alerted = true;
		evidence.alertQueued = await deps
			.alert({
				title: `Hosted shadow: the candidate ${word} differs from the issued one`,
				subject: { type: "stripe_customer", id: `hosted-shadow:${subjectOf(evidence)}` },
				summary:
					`Shadow ${evidence.mode} experiment for ${word} ${evidence.number ?? "(unknown)"} (${provider}) ` +
					`ended "${evidence.outcome}". ` +
					(fields.length ? `Differing fields: ${fields.join(", ")}. ` : "") +
					(evidence.pdf.candidateSha256 !== evidence.pdf.storedSha256 ? "The PDF differs from the stored original. " : "") +
					`Evidence: ${key}. The live document is unaffected; the hosted package must not be put in effect until this is explained.`,
			})
			.catch(() => false);
	}
	try {
		await deps.putEvidence(key, new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`));
	} catch (err) {
		await deps
			.alert({
				title: "Hosted shadow: an experiment's evidence could not be stored",
				subject: { type: "stripe_customer", id: `hosted-shadow-evidence:${subjectOf(evidence)}` },
				summary: `The ${evidence.mode} experiment for ${word} ${subjectOf(evidence)} ended "${evidence.outcome}", and its record (${key}) could not be written: ${errorText(err)}.`,
			})
			.catch(() => false);
	}
	return evidence;
}
