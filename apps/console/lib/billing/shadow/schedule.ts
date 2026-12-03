// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The two hooks the live path calls, each after the control port has issued: `scheduleShadowExperiment`
// from lib/billing/invoices.ts `mirrorPaidInvoice` (a фактура), and `scheduleShadowCreditNotes` from
// lib/billing/webhook-handler.ts after a refund event (its credit notes). Each schedules the shadow
// experiment and returns at once. Fire-and-forget by design (design 2026-12-03 §3.4): neither awaits
// the experiment, throws into the caller or changes its outcome. Without a shadow candidate in this
// process they do nothing at all.
//
// Experiments run one at a time, in the order they were scheduled, on a chain kept on globalThis (the
// webhook's chunk and a replay may each hold their own copy of this module). That keeps a burst of
// paid invoices from running many PDF renders at once beside the live ones, and each experiment has
// its own timeout, so one that hangs delays the next by at most that long.

import type { PaidInvoiceSource, RefundSource } from "@alethia/billing-api";
import { getShadowInvoiceDocuments, type ShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { log } from "@/lib/observability/log";

declare global {
	var __alethiaShadowChain: Promise<void> | undefined;
}

/** Appends `job` to the experiment chain when a shadow candidate is registered; logs, never throws. */
function enqueue(what: object, job: (shadow: ShadowInvoiceDocuments) => Promise<void>): void {
	try {
		const shadow = getShadowInvoiceDocuments();
		if (!shadow) return;
		const previous = globalThis.__alethiaShadowChain ?? Promise.resolve();
		const next = previous.then(() => job(shadow));
		// The chain never rejects: a failure here is logged and the next experiment still runs.
		globalThis.__alethiaShadowChain = next.catch((err: unknown) => {
			log.error("[hosted-shadow] the live experiment could not run", { err, ...what });
		});
	} catch (err) {
		log.error("[hosted-shadow] the live experiment could not be scheduled", { err, ...what });
	}
}

/**
 * Schedules the shadow experiment for a paid invoice the control has just issued a фактура for. Returns
 * immediately; a no-op when no shadow candidate is registered.
 */
export function scheduleShadowExperiment(src: PaidInvoiceSource): void {
	enqueue({ invoice: src.providerInvoiceId }, async (shadow) => {
		const [{ runShadowExperiment }, { productionShadowDeps }] = await Promise.all([import("./experiment"), import("./deps")]);
		await runShadowExperiment(src, "live", productionShadowDeps(shadow));
	});
}

/**
 * Schedules the shadow experiments for a refund event the control has just handled: one per refund it
 * issued a credit note for (experiment.ts `runCreditNoteShadowExperiments`). Returns immediately; a
 * no-op when no shadow candidate is registered.
 */
export function scheduleShadowCreditNotes(src: RefundSource): void {
	enqueue({ charge: src.providerChargeId, refund: src.providerRefundId }, async (shadow) => {
		const [{ runCreditNoteShadowExperiments }, { productionShadowDeps }] = await Promise.all([
			import("./experiment"),
			import("./deps"),
		]);
		await runCreditNoteShadowExperiments(src, "live", productionShadowDeps(shadow));
	});
}
