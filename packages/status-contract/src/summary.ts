// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The public payload status.alethialabs.io serves at `/api/summary.json`, and how fresh it promises
 * to be.
 *
 * The status page Worker builds this shape; the console's post-deploy smoke
 * (apps/console/scripts/e2e/public-hosts-check.ts) reads it and judges its age against
 * `FORCED_REFRESH_MS`. Both sides import it from here, so neither can change it alone.
 */

import type { Health, OverallState } from "./probes";

/** Bumped only on a breaking change to the payload. Consumers pin it. */
export const SUMMARY_VERSION = 1;

/** One component as the page and /api/summary.json report it. */
export interface ComponentSummary {
	id: string;
	name: string;
	description: string;
	health: Health;
	/** Why it is not up. Null when it is. */
	reason: string | null;
	/** Last response time in ms. Null when the fetch never completed. */
	ms: number | null;
	/** Fraction of successful checks over the retained window, or null if no history yet. */
	uptime90d: number | null;
	/** Oldest day first. Drives the uptime bar. */
	history: DayRollup[];
}

/** One component's checks on one UTC day. */
export interface DayRollup {
	day: string;
	total: number;
	up: number;
}

/** One incident, open or resolved. */
export interface IncidentSummary {
	id: number;
	component: string;
	componentName: string;
	startedAt: string;
	resolvedAt: string | null;
	worst: Health;
	reason: string | null;
}

/** The whole public payload. */
export interface Summary {
	version: number;
	generatedAt: string;
	state: OverallState;
	components: ComponentSummary[];
	incidents: IncidentSummary[];
}

/**
 * The longest the Worker goes without rewriting the snapshot, so the longest `generatedAt` can lag
 * while the page is healthy.
 *
 * Cloudflare's free plan allows **1000 KV writes per day**. A snapshot written every 60s is 1440 —
 * over the limit, so the page would stop updating partway through each day. The Worker therefore
 * writes only when something CHANGED, plus this periodic refresh so `generatedAt` cannot look frozen;
 * that lands around 150/day. A consumer judging staleness reads this number rather than restating it.
 */
export const FORCED_REFRESH_MS = 10 * 60 * 1000;
