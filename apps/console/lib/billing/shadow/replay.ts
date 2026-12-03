// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Replay and the E1 self-test (design 2026-12-03 §3.5 and §5), run by `hosted:shadow-replay` inside
// the console-hosted container with ALETHIA_HOSTED_SHADOW=1.
//
// REPLAY puts every issued document of the series — фактури AND credit notes, in number order —
// through the same experiment as a live issuance (exit criterion R1). For each it fetches the Stripe
// source READ-ONLY (`invoices.retrieve` for a фактура, `refunds.retrieve` for a credit note, nothing
// else; Uber's rule from the research: never call the provider in a way that could change anything)
// and runs the candidate with mode `replay`. A credit note is replayed against the state it was issued
// against (experiment.ts), so a credit note issued since cannot change the candidate's answer.
//
// THE COUNTS ARE PER KIND, and nothing is silently left out. Every row of the series is enumerated
// from the database; a row that cannot be replayed (a manual document, which has no Stripe source; a
// Stripe row missing its invoice or refund id) is listed under `notReplayed` with why, and the script
// treats that as "R1 not met", not as a pass. When nothing has been issued the honest result is
// "0 compared", which the script also reports as a failure, so "no mismatches" can never mean "no
// comparisons".
//
// THE SELF-TEST (E1) proves the comparison can fail: it replays one issued document twice, once with a
// field of the candidate's row changed and once with one byte of its PDF flipped, and passes only when
// both are recorded as mismatches and both paged the operator. It takes a фактура by default and any
// replayable document, a credit note included, by number.

import { asc, gte } from "drizzle-orm";
import type { PaidInvoiceSource, RefundSource } from "@alethia/billing-api";
import type { FacturaSource } from "@/lib/billing/factura/checks";
import type { ShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { getStripe } from "@/lib/billing/stripe";
import { getServiceDb } from "@/lib/db";
import { type Factura, factura } from "@/lib/db/schema";
import { productionShadowDeps } from "./deps";
import {
	runCreditNoteShadowExperiment,
	runShadowExperiment,
	type ShadowDocumentKind,
	type ShadowEvidence,
	type ShadowExperimentDeps,
	type ShadowOutcome,
	type ShadowTamper,
} from "./experiment";

/** Which issued documents a replay covers. */
export interface ReplayOptions {
	/** At most this many documents. */
	limit?: number;
	/** Only documents created on or after this instant. */
	since?: Date;
}

/**
 * The Stripe refund fields the replay itself reads (a `Stripe.Refund` satisfies it). The whole object is
 * handed to the candidate as the refund source's `raw`, which its credit-note issuer narrows.
 */
export interface ReplayRefund {
	id: string;
	object: "refund";
	charge: string | { id: string } | null;
}

/** What a replay or the self-test reads besides the experiment itself, replaceable in tests. */
export interface ReplayDeps {
	experiment: ShadowExperimentDeps;
	/** Every issued document of the series, of every kind and source, in number order. */
	documents(options: ReplayOptions): Promise<Factura[]>;
	/** The Stripe invoice of a фактура, read-only (a `Stripe.Invoice`; the issuer reads these fields). */
	retrieveInvoice(stripeInvoiceId: string): Promise<FacturaSource>;
	/** The Stripe refund of a credit note, read-only (a `Stripe.Refund`). */
	retrieveRefund(stripeRefundId: string): Promise<ReplayRefund>;
}

/** One kind's counts, by outcome. */
export interface ReplayCounts {
	/** Documents of this kind in the series that a replay could run. */
	issued: number;
	compared: number;
	outcomes: Record<ShadowOutcome, number>;
}

/** A replay's counts, in total and per kind. */
export interface ReplaySummary {
	compared: number;
	outcomes: Record<ShadowOutcome, number>;
	/** The same counts for each kind, so "0 credit notes compared" is visible beside the фактури. */
	byKind: Record<ShadowDocumentKind, ReplayCounts>;
	/** The documents that did not match, with their kind and outcome. */
	failures: { number: string; kind: ShadowDocumentKind; outcome: ShadowOutcome }[];
	/** Documents of the series the replay could not run at all, and why. A non-empty list is not a pass. */
	notReplayed: { number: string; kind: string; why: string }[];
}

/** Zero of every outcome. */
function noOutcomes(): Record<ShadowOutcome, number> {
	return { match: 0, mismatch: 0, error: 0, timeout: 0 };
}

/** An empty summary. */
function emptySummary(): ReplaySummary {
	return {
		compared: 0,
		outcomes: noOutcomes(),
		byKind: {
			invoice: { issued: 0, compared: 0, outcomes: noOutcomes() },
			credit_note: { issued: 0, compared: 0, outcomes: noOutcomes() },
		},
		failures: [],
		notReplayed: [],
	};
}

/** The kind a row replays as, or why it cannot be replayed. */
function replayKind(row: Factura): { kind: ShadowDocumentKind } | { why: string } {
	if (row.source !== "stripe") return { why: `a ${row.source} document has no Stripe source to replay from` };
	if (row.kind === "invoice") return row.stripeInvoiceId ? { kind: "invoice" } : { why: "it names no Stripe invoice" };
	if (row.kind === "credit_note") return row.stripeRefundId ? { kind: "credit_note" } : { why: "it names no Stripe refund" };
	return { why: `kind ${row.kind} is not replayed` };
}

/** The paid-invoice source of an issued фактура, as the webhook would have given it. */
function sourceOf(row: Factura, inv: FacturaSource): PaidInvoiceSource {
	const paidAt = inv.status_transitions?.paid_at;
	return {
		provider: "stripe",
		providerInvoiceId: inv.id ?? row.stripeInvoiceId ?? "",
		organizationId: row.organizationId ?? "",
		paidAt: paidAt ? new Date(paidAt * 1000) : row.createdAt,
		currency: inv.currency,
		totalMinor: inv.total,
		raw: inv,
	};
}

/** The refund source of an issued credit note, as `charge.refund.updated` would have given it. */
function refundSourceOf(refund: ReplayRefund): RefundSource {
	const charge = typeof refund.charge === "string" ? refund.charge : (refund.charge?.id ?? "");
	return { providerChargeId: charge, providerRefundId: refund.id, raw: refund };
}

/** Whether `row` is a фактура the replay can run (the self-test's default). */
function isReplayableInvoice(row: Factura): boolean {
	const how = replayKind(row);
	return "kind" in how && how.kind === "invoice";
}

/** Replays one issued document of `kind` through the experiment with `mode`, optionally tampered (self-test). */
async function replayOne(
	row: Factura,
	kind: ShadowDocumentKind,
	deps: ReplayDeps,
	mode: "replay" | "self-test",
	tamper?: ShadowTamper,
): Promise<ShadowEvidence> {
	if (kind === "credit_note") {
		const refund = await deps.retrieveRefund(row.stripeRefundId ?? "");
		return runCreditNoteShadowExperiment(refundSourceOf(refund), mode, deps.experiment, tamper);
	}
	const inv = await deps.retrieveInvoice(row.stripeInvoiceId ?? "");
	return runShadowExperiment(sourceOf(row, inv), mode, deps.experiment, tamper);
}

/** Replays every issued document of the series (within `options`) through the shadow experiment, one at a time. */
export async function replayShadow(deps: ReplayDeps, options: ReplayOptions = {}): Promise<ReplaySummary> {
	const summary = emptySummary();
	for (const row of await deps.documents(options)) {
		const how = replayKind(row);
		if ("why" in how) {
			summary.notReplayed.push({ number: row.number, kind: row.kind, why: how.why });
			continue;
		}
		const counts = summary.byKind[how.kind];
		counts.issued += 1;
		let evidence: ShadowEvidence;
		try {
			evidence = await replayOne(row, how.kind, deps, "replay");
		} catch (err) {
			// The Stripe read failed; the experiment never ran. Counted, so it cannot pass as compared.
			deps.experiment.reads.log.error("[hosted-shadow] replay could not read the Stripe source", { err, number: row.number });
			summary.outcomes.error += 1;
			counts.outcomes.error += 1;
			summary.failures.push({ number: row.number, kind: how.kind, outcome: "error" });
			continue;
		}
		summary.compared += 1;
		counts.compared += 1;
		summary.outcomes[evidence.outcome] += 1;
		counts.outcomes[evidence.outcome] += 1;
		if (evidence.outcome !== "match") summary.failures.push({ number: row.number, kind: how.kind, outcome: evidence.outcome });
	}
	return summary;
}

/** The E1 self-test's two experiments and whether each was caught. */
export interface SelfTestResult {
	passed: boolean;
	field: ShadowEvidence;
	pdf: ShadowEvidence;
}

/** The field the self-test changes: a date no document of this series can carry. */
const TAMPERED_ISSUE_DATE = "1970-01-01";

/**
 * E1: replays one issued document (`number`, of either kind, else the latest Stripe фактура) with a
 * changed field and, separately, a flipped PDF byte. Passes when both are recorded as mismatches that
 * name what was changed and both paged the operator. Throws when there is no document to test with.
 */
export async function shadowSelfTest(deps: ReplayDeps, number?: string): Promise<SelfTestResult> {
	const rows = await deps.documents({});
	const row = number ? rows.find((r) => r.number === number) : rows.filter(isReplayableInvoice).at(-1);
	if (!row) throw new Error(number ? `no issued document numbered ${number}` : "no issued Stripe фактура to self-test with");
	const how = replayKind(row);
	if ("why" in how) throw new Error(`document ${row.number} cannot be replayed: ${how.why}`);
	const field = await replayOne(row, how.kind, deps, "self-test", {
		insert: (insert) => ({ ...insert, issueDate: TAMPERED_ISSUE_DATE }),
	});
	const pdf = await replayOne(row, how.kind, deps, "self-test", {
		pdf: (bytes) => {
			const out = Uint8Array.from(bytes);
			const last = out.length - 1;
			if (last >= 0) out[last] = (out[last] ?? 0) ^ 0xff;
			return out;
		},
	});
	const fieldCaught = field.outcome === "mismatch" && field.alerted && field.fieldDiff.some((d) => d.field === "issueDate");
	const pdfCaught =
		pdf.outcome === "mismatch" && pdf.alerted && pdf.pdf.candidateSha256 !== null && pdf.pdf.candidateSha256 !== pdf.pdf.storedSha256;
	return { passed: fieldCaught && pdfCaught, field, pdf };
}

/** The production replay dependencies for the registered shadow candidate. */
export function productionReplayDeps(shadow: ShadowInvoiceDocuments): ReplayDeps {
	return {
		experiment: productionShadowDeps(shadow),
		async documents(options) {
			// EVERY row of the series: the replay decides per row what it can run, and lists the rest.
			const query = getServiceDb()
				.select()
				.from(factura)
				.where(options.since ? gte(factura.createdAt, options.since) : undefined)
				.orderBy(asc(factura.number));
			return options.limit ? query.limit(options.limit) : query;
		},
		retrieveInvoice: (id) => getStripe().invoices.retrieve(id),
		retrieveRefund: (id) => getStripe().refunds.retrieve(id),
	};
}
