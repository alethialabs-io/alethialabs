// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Replay and the E1 self-test (design 2026-12-03 §3.5 and §5), run by `hosted:shadow-replay` inside
// the console-hosted container with ALETHIA_HOSTED_SHADOW=1.
//
// REPLAY puts every issued фактура through the same experiment as a live issuance, in number order:
// it reads the row, fetches its Stripe invoice READ-ONLY (`invoices.retrieve`, nothing else; Uber's
// rule from the research: never call the provider in a way that could change anything), and runs the
// candidate with mode `replay`. When nothing has been issued, its honest result is "0 compared", which
// the script reports as a failure, so "no mismatches" can never mean "no comparisons".
//
// SCOPE: фактури (kind `invoice`) issued from Stripe. Credit notes are NOT replayed yet: the recording
// core refuses the credit-note store, because the candidate's credit-note path reads the original
// фактура and the refund and would need its own recorded inputs. Manual documents have no Stripe
// source to replay from.
//
// THE SELF-TEST (E1) proves the comparison can fail: it replays one issued document twice, once with a
// field of the candidate's row changed and once with one byte of its PDF flipped, and passes only when
// both are recorded as mismatches and both paged the operator.

import { and, asc, eq, gte, isNotNull } from "drizzle-orm";
import type { PaidInvoiceSource } from "@alethia/billing-api";
import type { FacturaSource } from "@/lib/billing/factura/checks";
import type { ShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { getStripe } from "@/lib/billing/stripe";
import { getServiceDb } from "@/lib/db";
import { type Factura, factura } from "@/lib/db/schema";
import { productionShadowDeps } from "./deps";
import { runShadowExperiment, type ShadowEvidence, type ShadowExperimentDeps, type ShadowOutcome } from "./experiment";

/** Which issued documents a replay covers. */
export interface ReplayOptions {
	/** At most this many documents. */
	limit?: number;
	/** Only documents created on or after this instant. */
	since?: Date;
}

/** What a replay or the self-test reads besides the experiment itself, replaceable in tests. */
export interface ReplayDeps {
	experiment: ShadowExperimentDeps;
	/** The issued Stripe фактури, in number order. */
	documents(options: ReplayOptions): Promise<Factura[]>;
	/** The Stripe invoice of a document, read-only (a `Stripe.Invoice`; the issuer reads these fields). */
	retrieveInvoice(stripeInvoiceId: string): Promise<FacturaSource>;
}

/** A replay's counts, by outcome. */
export interface ReplaySummary {
	compared: number;
	outcomes: Record<ShadowOutcome, number>;
	/** The documents that did not match, with their outcome. */
	failures: { number: string; outcome: ShadowOutcome }[];
}

/** The paid-invoice source of an issued document, as the webhook would have given it. */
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

/** Replays one issued document through the experiment with `mode`, optionally tampered (self-test). */
async function replayOne(
	row: Factura,
	deps: ReplayDeps,
	mode: "replay" | "self-test",
	tamper?: Parameters<typeof runShadowExperiment>[3],
): Promise<ShadowEvidence> {
	const inv = await deps.retrieveInvoice(row.stripeInvoiceId ?? "");
	return runShadowExperiment(sourceOf(row, inv), mode, deps.experiment, tamper);
}

/** Replays every issued Stripe фактура (within `options`) through the shadow experiment, one at a time. */
export async function replayShadow(deps: ReplayDeps, options: ReplayOptions = {}): Promise<ReplaySummary> {
	const summary: ReplaySummary = { compared: 0, outcomes: { match: 0, mismatch: 0, error: 0, timeout: 0 }, failures: [] };
	for (const row of await deps.documents(options)) {
		let evidence: ShadowEvidence;
		try {
			evidence = await replayOne(row, deps, "replay");
		} catch (err) {
			// The Stripe read failed; the experiment never ran. Counted, so it cannot pass as compared.
			deps.experiment.reads.log.error("[hosted-shadow] replay could not read the Stripe invoice", { err, number: row.number });
			summary.outcomes.error += 1;
			summary.failures.push({ number: row.number, outcome: "error" });
			continue;
		}
		summary.compared += 1;
		summary.outcomes[evidence.outcome] += 1;
		if (evidence.outcome !== "match") summary.failures.push({ number: row.number, outcome: evidence.outcome });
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
 * E1: replays one issued document (`number`, else the latest) with a changed field and, separately, a
 * flipped PDF byte. Passes when both are recorded as mismatches that name what was changed and both
 * paged the operator. Throws when there is no issued document to test with.
 */
export async function shadowSelfTest(deps: ReplayDeps, number?: string): Promise<SelfTestResult> {
	const rows = await deps.documents({});
	const row = number ? rows.find((r) => r.number === number) : rows.at(-1);
	if (!row) throw new Error(number ? `no issued Stripe фактура numbered ${number}` : "no issued Stripe фактура to self-test with");
	const field = await replayOne(row, deps, "self-test", {
		insert: (insert) => ({ ...insert, issueDate: TAMPERED_ISSUE_DATE }),
	});
	const pdf = await replayOne(row, deps, "self-test", {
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
			const where = [eq(factura.kind, "invoice"), eq(factura.source, "stripe"), isNotNull(factura.stripeInvoiceId)];
			if (options.since) where.push(gte(factura.createdAt, options.since));
			const query = getServiceDb()
				.select()
				.from(factura)
				.where(and(...where))
				.orderBy(asc(factura.number));
			return options.limit ? query.limit(options.limit) : query;
		},
		retrieveInvoice: (id) => getStripe().invoices.retrieve(id),
	};
}
