// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inbound support-email reconcile sweep (MAIL-L4 #7251; contract #7249 §4): nothing is lost
// while the webhook is down, and mail received before the HTTPS subscription exists is backfilled.
//
// Every 10 minutes it lists the prefix with the reader key and ingests each object that is
//   - not SES's setup probe,
//   - named like a SES messageId (anything else under the prefix is not SES's and is left alone),
//   - not already in the ledger, and
//   - at least 5 minutes old, so it never races the live notification for the same message.
// A swept message has no verdicts (`SWEPT_VERDICTS`), so its sender is never authenticated: it lands
// as `unmatched` (reason `no_notification`) for staff triage, and a notification that arrives later
// may still upgrade it once (ingest.ts).
//
// It runs in-process, like the console's other sweepers (registerLoop + superviseLoop, booted from
// instrumentation.ts), and does nothing — not even a list call — while the inbound path is not
// configured (a self-hoster without SES receiving).

import { registerLoop, superviseLoop } from "@/lib/observability/heartbeats";
import { log } from "@/lib/observability/log";
import { readSupportInboundConfig } from "./env";
import {
	ingestInboundEmail,
	ledgeredMessageIds,
	type InboundIngestDeps,
} from "./ingest";
import { isSetupNotificationKey, SWEPT_VERDICTS } from "./notification";
import type { InboundObjectListing } from "./types";

/** How often the sweep runs. */
export const SUPPORT_INBOUND_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** How old an object must be before the sweep takes it (the live notification's head start). */
export const SUPPORT_INBOUND_SWEEP_MIN_AGE_MS = 5 * 60 * 1000;

/** At most this many objects are ingested per tick; the rest wait for the next one. */
export const SUPPORT_INBOUND_SWEEP_BATCH = 50;

/** Stable supervision id (lib/observability/heartbeats.ts). */
export const SUPPORT_INBOUND_SWEEP_LOOP_ID = "support-inbound-sweep";

/** The shape of a SES messageId (notification.ts validates the same). */
const SES_MESSAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The counts one tick reports to /health. Never mail content. */
export interface SupportInboundSweepResult {
	listed: number;
	candidates: number;
	ingested: number;
	failed: number;
}

/**
 * The listings the sweep should ingest, oldest first: under `prefix`, a SES messageId name, not the
 * setup probe, and older than the minimum age. Pure, so the filter is tested without a bucket.
 */
export function sweepCandidates(
	listings: readonly InboundObjectListing[],
	prefix: string,
	now: Date,
): { key: string; sesMessageId: string; lastModified: Date }[] {
	const cutoff = now.getTime() - SUPPORT_INBOUND_SWEEP_MIN_AGE_MS;
	return listings
		.filter((o) => o.key.startsWith(prefix) && !isSetupNotificationKey(o.key, prefix))
		.map((o) => ({ ...o, sesMessageId: o.key.slice(prefix.length) }))
		.filter((o) => SES_MESSAGE_ID.test(o.sesMessageId))
		.filter((o) => o.lastModified.getTime() <= cutoff)
		.sort((a, b) => a.lastModified.getTime() - b.lastModified.getTime());
}

/** One sweep over the bucket with the given ports. */
export async function runSupportInboundSweepWith(
	deps: InboundIngestDeps,
	prefix: string,
	now: Date,
): Promise<SupportInboundSweepResult> {
	const listings: InboundObjectListing[] = [];
	for await (const o of deps.store.listObjects(prefix)) listings.push(o);
	const eligible = sweepCandidates(listings, prefix, now);
	const known = await ledgeredMessageIds(
		deps.db,
		eligible.map((c) => c.sesMessageId),
	);
	const todo = eligible
		.filter((c) => !known.has(c.sesMessageId))
		.slice(0, SUPPORT_INBOUND_SWEEP_BATCH);

	let ingested = 0;
	let failed = 0;
	for (const c of todo) {
		try {
			await ingestInboundEmail(deps, {
				sesMessageId: c.sesMessageId,
				key: c.key,
				receivedAt: c.lastModified,
				verdicts: SWEPT_VERDICTS,
				fromHint: "",
				source: "sweep",
			});
			ingested++;
		} catch (err) {
			// Transient: left unledgered, so the next tick tries it again.
			failed++;
			log.warn("[support-inbound] sweep could not ingest an object", {
				sesMessageId: c.sesMessageId,
				err,
			});
		}
	}
	return { listed: listings.length, candidates: todo.length, ingested, failed };
}

/** One sweep with the production wiring; a no-op while the inbound path is not configured. */
export async function runSupportInboundSweep(): Promise<SupportInboundSweepResult | null> {
	const cfg = readSupportInboundConfig();
	if (!cfg.configured) return null;
	const { supportInboundDeps } = await import("./runtime");
	return runSupportInboundSweepWith(
		supportInboundDeps(cfg.config),
		cfg.config.prefix,
		new Date(),
	);
}

declare global {
	var __alethiaSupportInboundSweep: ReturnType<typeof setInterval> | undefined;
}

/**
 * Starts the sweep in-process every {@link SUPPORT_INBOUND_SWEEP_INTERVAL_MS} (idempotent across HMR).
 * Not started without a database or without the inbound configuration. Running it on several
 * instances is safe: the ledger insert is the claim, so two sweeps of one object write it once.
 */
export function startSupportInboundSweeper(): void {
	if (globalThis.__alethiaSupportInboundSweep) return;
	if (!process.env.ALETHIA_DATABASE_URL) return;
	if (!readSupportInboundConfig().configured) return;
	registerLoop(SUPPORT_INBOUND_SWEEP_LOOP_ID, {
		intervalMs: SUPPORT_INBOUND_SWEEP_INTERVAL_MS,
	});
	globalThis.__alethiaSupportInboundSweep = setInterval(() => {
		void superviseLoop(SUPPORT_INBOUND_SWEEP_LOOP_ID, runSupportInboundSweep);
	}, SUPPORT_INBOUND_SWEEP_INTERVAL_MS);
}
