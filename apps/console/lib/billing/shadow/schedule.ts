// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one hook the live path calls (lib/billing/invoices.ts `mirrorPaidInvoice`, after the control
// port issued a фактура): schedules a shadow experiment and returns at once. Fire-and-forget by
// design (design 2026-12-03 §3.4): it never awaits the experiment, never throws into the caller and
// never changes its outcome. Without a shadow candidate in this process it does nothing at all.
//
// Experiments run one at a time, in the order they were scheduled, on a chain kept on globalThis (the
// webhook's chunk and a replay may each hold their own copy of this module). That keeps a burst of
// paid invoices from running many PDF renders at once beside the live ones, and each experiment has
// its own timeout, so one that hangs delays the next by at most that long.

import type { PaidInvoiceSource } from "@alethia/billing-api";
import { getShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { log } from "@/lib/observability/log";

declare global {
	var __alethiaShadowChain: Promise<void> | undefined;
}

/**
 * Schedules the shadow experiment for a paid invoice the control has just issued a фактура for. Returns
 * immediately; a no-op when no shadow candidate is registered.
 */
export function scheduleShadowExperiment(src: PaidInvoiceSource): void {
	try {
		const shadow = getShadowInvoiceDocuments();
		if (!shadow) return;
		const previous = globalThis.__alethiaShadowChain ?? Promise.resolve();
		const next = previous.then(async () => {
			const [{ runShadowExperiment }, { productionShadowDeps }] = await Promise.all([
				import("./experiment"),
				import("./deps"),
			]);
			await runShadowExperiment(src, "live", productionShadowDeps(shadow));
		});
		// The chain never rejects: a failure here is logged and the next experiment still runs.
		globalThis.__alethiaShadowChain = next.catch((err: unknown) => {
			log.error("[hosted-shadow] the live experiment could not run", { err, invoice: src.providerInvoiceId });
		});
	} catch (err) {
		log.error("[hosted-shadow] the live experiment could not be scheduled", { err, invoice: src.providerInvoiceId });
	}
}
