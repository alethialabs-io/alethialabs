// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The production dependencies of a shadow experiment (experiment.ts): the live фактура or credit note
// and the state a credit note was issued against, from the database; the real READ-ONLY reads (object
// storage, the ECB rate, Stripe, the e-shop number); the evidence writer and the control side's operator
// alert. Imported lazily by schedule.ts and replay.ts, so a process without a shadow candidate never
// evaluates it. Every database read here is a SELECT through the service role.

import { and, asc, eq, lt } from "drizzle-orm";
import { ecbEurRate } from "@/lib/billing/ecb-rate";
import { dbFacturaStore } from "@/lib/billing/factura/issue";
import type { ShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { alertOperator } from "@/lib/billing/operator-alert";
import { nraEshopNumber } from "@/lib/billing/provider/direct-card";
import { getStripe } from "@/lib/billing/stripe";
import { getServiceDb } from "@/lib/db";
import { type Factura, factura } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { storage } from "@/lib/storage";
import { INVOICE_PDF_BUCKET } from "@/lib/storage/invoice-pdf";
import { SHADOW_TIMEOUT_MS, type ShadowExperimentDeps } from "./experiment";
import type { CreditNoteState } from "./recording-core";

/** The live credit note of a Stripe refund (as dbCreditNoteStore.findCreditNote reads it), or null. */
async function findLiveCreditNote(stripeRefundId: string): Promise<Factura | null> {
	const [row] = await getServiceDb()
		.select()
		.from(factura)
		.where(and(eq(factura.stripeRefundId, stripeRefundId), eq(factura.kind, "credit_note")))
		.limit(1);
	return row ?? null;
}

/**
 * The state the live credit note `live` was issued against: the фактура it corrects, and the credit
 * notes against that фактура with a LOWER number. Numbers are taken in issue order inside the issuing
 * transaction (factura/issue.ts), and the issuer sums the earlier credit notes before it takes one, so
 * these are exactly the rows its `creditedMinor` saw. A number is ten fixed-width digits
 * (factura/checks.ts `isLegalInvoiceNumber`), so the text comparison is the numeric one.
 */
async function creditNoteState(live: Factura): Promise<CreditNoteState> {
	if (live.kind !== "credit_note" || !live.originalFacturaId) {
		throw new Error(`document ${live.number} is not a credit note against a фактура`);
	}
	const db = getServiceDb();
	const [original] = await db.select().from(factura).where(eq(factura.id, live.originalFacturaId)).limit(1);
	if (!original) throw new Error(`the фактура credit note ${live.number} corrects could not be read`);
	const prior = await db
		.select()
		.from(factura)
		.where(
			and(
				eq(factura.originalFacturaId, original.id),
				eq(factura.kind, "credit_note"),
				lt(factura.number, live.number),
			),
		)
		.orderBy(asc(factura.number));
	return { original, prior };
}

/** The experiment's dependencies in this process, for the registered shadow candidate. */
export function productionShadowDeps(shadow: ShadowInvoiceDocuments): ShadowExperimentDeps {
	const shadowLog = log.child({ component: "hosted-shadow" });
	return {
		candidate: { port: shadow.port, info: shadow.candidate },
		findLive: (providerInvoiceId) => dbFacturaStore.findIssued(providerInvoiceId),
		findLiveCreditNote,
		creditNoteState,
		// Read-only, and core's own read (never the candidate's): a whole-charge refund event names no refund.
		refundsOfCharge: async (chargeId) => (await getStripe().refunds.list({ charge: chargeId, limit: 100 })).data,
		reads: {
			getObject: (key) => storage.get(INVOICE_PDF_BUCKET, key),
			async eurRate(currency, day) {
				// As lib/hosted.ts: noon UTC is the same calendar day as `day` wherever the supplier works.
				const rate = await ecbEurRate(currency, new Date(`${day}T12:00:00Z`));
				return rate ? { rate: rate.eurPerUnit, source: rate.source } : null;
			},
			stripe: () => getStripe(),
			nraEshopNumber: () => nraEshopNumber(),
			log: {
				info: (message, fields) => shadowLog.info(message, { ...fields }),
				error: (message, fields) => shadowLog.error(message, { ...fields }),
			},
		},
		putEvidence: (key, body) => storage.put(INVOICE_PDF_BUCKET, key, body, "application/json"),
		alert: alertOperator,
		clock: () => new Date(),
		timeoutMs: SHADOW_TIMEOUT_MS,
	};
}
