// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The production dependencies of a shadow experiment (experiment.ts): the live фактура from the
// database, the real READ-ONLY reads (object storage, the ECB rate, Stripe, the e-shop number), the
// evidence writer and the control side's operator alert. Imported lazily by schedule.ts and
// replay.ts, so a process without a shadow candidate never evaluates it.

import { ecbEurRate } from "@/lib/billing/ecb-rate";
import { dbFacturaStore } from "@/lib/billing/factura/issue";
import type { ShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { alertOperator } from "@/lib/billing/operator-alert";
import { nraEshopNumber } from "@/lib/billing/provider/direct-card";
import { getStripe } from "@/lib/billing/stripe";
import { log } from "@/lib/observability/log";
import { storage } from "@/lib/storage";
import { INVOICE_PDF_BUCKET } from "@/lib/storage/invoice-pdf";
import { SHADOW_TIMEOUT_MS, type ShadowExperimentDeps } from "./experiment";

/** The experiment's dependencies in this process, for the registered shadow candidate. */
export function productionShadowDeps(shadow: ShadowInvoiceDocuments): ShadowExperimentDeps {
	const shadowLog = log.child({ component: "hosted-shadow" });
	return {
		candidate: { port: shadow.port, info: shadow.candidate },
		findLive: (providerInvoiceId) => dbFacturaStore.findIssued(providerInvoiceId),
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
