// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shadow replay and its self-test (design 2026-12-03 §3.5 and §5, lib/billing/shadow/replay.ts).
// Run inside the console-hosted container, whose environment already sets ALETHIA_DEPLOYMENT_MODE=hosted
// and ALETHIA_HOSTED_SHADOW=1, so this process loads the hosted package as the shadow candidate exactly
// as the server does (lib/hosted.ts):
//
//   pnpm -C apps/console run hosted:shadow-replay [-- --limit=<n>] [--since=<ISO date>]
//   pnpm -C apps/console run hosted:shadow-replay -- --self-test [--number=<0000000001>]
//
// Replay puts every issued document of the series — фактури and credit notes — through the experiment
// and writes one evidence record per document under shadow/ in the invoice bucket, then prints the
// counts per kind. It reads the database, object storage and Stripe; it writes only those evidence
// records, and pages the operator on each mismatch, error or timeout. `--number` takes a credit note too.
//
// Exit codes: 0 — every document of the series compared and matched (replay), or both deliberate
// changes were caught (self-test); 1 — a mismatch, error or timeout, a self-test change that was NOT
// caught, or the run could not start; 2 — replay compared nothing, which is not a pass; 3 — everything
// replayed matched, but some documents of the series could not be replayed (R1 is not met).

import { getShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import type { ShadowEvidence } from "@/lib/billing/shadow/experiment";
import { productionReplayDeps, replayShadow, shadowSelfTest } from "@/lib/billing/shadow/replay";
import { HOSTED_SHADOW_ENV, loadHostedModule } from "@/lib/hosted";
import { allowEsmOnlyPackages } from "./lib/esm-only-packages";

/** The value of `--name=value` in `argv`, or null. */
function arg(argv: readonly string[], name: string): string | null {
	const prefix = `--${name}=`;
	return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? null;
}

/** Prints one self-test experiment: how it ended, whether it paged, and which fields differed. */
function report(name: string, e: ShadowEvidence): void {
	const paged = e.alerted ? (e.alertQueued ? "yes (queued)" : "yes (NOT queued: no alert org, rule or channel)") : "no";
	console.log(`${name}: ${e.outcome}, paged: ${paged}, fields: ${e.fieldDiff.map((d) => d.field).join(", ") || "-"}`);
}

/** Runs the replay or the self-test; resolves to the exit code. */
async function main(argv: readonly string[]): Promise<number> {
	await allowEsmOnlyPackages();
	const state = await loadHostedModule();
	const shadow = getShadowInvoiceDocuments();
	if (!shadow) {
		console.error(
			`refused: no shadow candidate is registered in this process (hosted module: ${state.kind}). ` +
				`Run it where ALETHIA_DEPLOYMENT_MODE=hosted, ${HOSTED_SHADOW_ENV}=1 and the hosted package is installed.`,
		);
		return 1;
	}
	const deps = productionReplayDeps(shadow);

	if (argv.includes("--self-test")) {
		const result = await shadowSelfTest(deps, arg(argv, "number") ?? undefined);
		report("changed field", result.field);
		report("flipped PDF byte", result.pdf);
		console.log(result.passed ? "self-test PASSED: both deliberate changes were recorded as mismatches and paged" : "self-test FAILED");
		return result.passed ? 0 : 1;
	}

	const limitArg = arg(argv, "limit");
	const sinceArg = arg(argv, "since");
	const limit = limitArg ? Number.parseInt(limitArg, 10) : undefined;
	const since = sinceArg ? new Date(sinceArg) : undefined;
	if ((limit !== undefined && !(limit > 0)) || (since && Number.isNaN(since.getTime()))) {
		console.error("refused: --limit must be a positive integer and --since an ISO date");
		return 1;
	}
	const summary = await replayShadow(deps, { limit, since });
	const o = summary.outcomes;
	console.log(`compared ${summary.compared}: ${o.match} match, ${o.mismatch} mismatch, ${o.error} error, ${o.timeout} timeout`);
	for (const [kind, c] of Object.entries(summary.byKind)) {
		const k = c.outcomes;
		console.log(
			`  ${kind === "credit_note" ? "credit notes" : "фактури"}: ${c.issued} in the series, compared ${c.compared}: ` +
				`${k.match} match, ${k.mismatch} mismatch, ${k.error} error, ${k.timeout} timeout`,
		);
	}
	for (const f of summary.failures) console.log(`  ${f.number} (${f.kind}): ${f.outcome}`);
	for (const n of summary.notReplayed) console.log(`  ${n.number} (${n.kind}): NOT replayed — ${n.why}`);
	if (summary.compared === 0 && summary.failures.length === 0) {
		console.log("0 compared: there is nothing to prove the candidate with yet. This is not a pass.");
		return 2;
	}
	if (summary.failures.length > 0) return 1;
	if (summary.notReplayed.length > 0) {
		console.log(`${summary.notReplayed.length} document(s) of the series were not replayed: R1 is not met.`);
		return 3;
	}
	return 0;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err: unknown) => {
		console.error("hosted:shadow-replay failed:", err instanceof Error ? err.message : err);
		process.exit(1);
	},
);
