// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure derivations behind the Evidence page (chain of custody, 2026-12-26): what an environment's
// STATE is, whether it NEEDS ATTENTION, and the one total order the list is walked in. No JSX, no
// React, so the same code runs in the `evidence.page` read (which filters, orders and pages on the
// server) and in the chain on the client, and is unit-testable alone.
//
// THE STATES (SPEC §1, the State facet): `stopped` — the latest plan or deploy failed a check,
// so the deploy stopped before it changed anything (checks are fail-closed); `altered` — the receipt
// the page shows no longer matches its own signature, so it proves nothing; `drift` — the last drift
// check found resources changed outside Alethia; `exception` — an exception is in force on the
// environment; `never` — nothing has been verified there; `matches` — none of those. A row can be in
// more than one (drifted AND under an exception); the facet matches any of them.
//
// NEEDS ATTENTION is narrower than the states, and a row carries at most ONE marker, the most urgent:
// stopped, then a receipt whose signature does not match, then drifted, then an exception ending
// within three days, then never verified. Everything else is "In line" and carries no marker.
//
// A broken signature outranks drift: drift says the cloud moved away from a proven apply; a broken
// signature says there is no proven apply at all. It ranks after a stopped deploy only because that
// is the newer event and its chain draws the apply in force, with its broken signature, beneath it.
//
// Whether a receipt is altered is decided on the server (node:crypto, lib/evidence/receipt-verify.ts)
// and handed in as a boolean, so this module stays free of server code.

import { compareSortText } from "@/lib/queries/keyset";
import type { EvidenceApplied, EvidenceEnvRow, EvidencePlan, EvidenceWaiver } from "@/lib/queries/evidence";
import type { SignedReceipt, VerifyReport } from "@/types/jsonb.types";

/** Grayscale-first semantic tone (the design-canvas scan cards read it too). */
export type Tone = "good" | "warn" | "bad" | "unknown" | "muted";

/** The State facet's values, in the order the facet lists them (SPEC §5 `state=`). */
export const STATE_KEYS = ["stopped", "altered", "drift", "exception", "never", "matches"] as const;

/** One State facet value. */
export type StateKey = (typeof STATE_KEYS)[number];

/** Narrows an arbitrary (URL-carried) string to a State facet value. */
export function isStateKey(value: string): value is StateKey {
	return STATE_KEYS.some((k) => k === value);
}

/** The marker a row needing attention carries; null for a row that is in line. */
export type Attention = "stopped" | "altered" | "drifted" | "ending" | "never";

/** An exception counts as "ending" — and puts its environment under Needs attention — this close to its end. */
export const ENDING_WITHIN_MS = 3 * 24 * 60 * 60 * 1000;

/** The in-force exceptions recorded on one environment (matched by the deploy job's environment id). */
export function envExceptions(waivers: readonly EvidenceWaiver[], row: EvidenceEnvRow): EvidenceWaiver[] {
	return waivers.filter((w) => w.active && w.environmentId === row.environmentId);
}

/** The in-force exception that ends first (an open-ended one never "ends"), or null. */
export function soonestEnding(exceptions: readonly EvidenceWaiver[]): EvidenceWaiver | null {
	let best: EvidenceWaiver | null = null;
	for (const w of exceptions) {
		if (!w.expiry) continue;
		if (!best?.expiry || w.expiry < best.expiry) best = w;
	}
	return best;
}

/** Whether an exception ends within {@link ENDING_WITHIN_MS} of `now` (and has not ended). */
export function isEnding(w: EvidenceWaiver, now: number): boolean {
	if (!w.active || !w.expiry) return false;
	const end = Date.parse(w.expiry);
	return Number.isFinite(end) && end > now && end - now <= ENDING_WITHIN_MS;
}

/** The apply in force for an environment: what runs now, and the receipt that proves it. */
export interface InForce {
	jobId: string;
	/** When it was applied. */
	at: string;
	receipt: SignedReceipt;
	/** The report the apply was judged with before it ran. */
	report: VerifyReport;
	appliedBy: string | null;
	approval: EvidenceApplied["approval"];
	/** The plan it ran, when the read names one. */
	plan: EvidencePlan | null;
	/** Who operates the runner that applied it, when the read says. */
	runnerOperator?: "managed" | "self" | null;
}

/**
 * The apply in force (S1). The read's `applied` when it was read — null there means nothing was ever
 * applied with a receipt, and is not second-guessed. A row read without it (an older payload) falls
 * back to its latest verdict when that was a deploy that sealed a receipt and did not fail.
 */
export function inForceOf(row: EvidenceEnvRow): InForce | null {
	if (row.applied !== undefined) {
		const a = row.applied;
		return a
			? { jobId: a.jobId, at: a.appliedAt, receipt: a.receipt, report: a.receipt.receipt.report, appliedBy: a.appliedBy, approval: a.approval, plan: a.plan ?? null, runnerOperator: a.runnerOperator ?? null }
			: null;
	}
	const v = row.verify;
	if (v?.jobType !== "DEPLOY" || !v.receipt || isStopVerdict(v)) return null;
	return { jobId: v.jobId, at: v.evaluatedAt, receipt: v.receipt, report: v.receipt.receipt.report, appliedBy: null, approval: null, plan: null };
}

/**
 * The receipt an environment's Receipt window shows, and so the one whose signature the server
 * decides: the apply in force, else the latest verdict's own (a plan's receipt).
 */
export function shownReceipt(row: EvidenceEnvRow): { jobId: string; receipt: SignedReceipt } | null {
	const live = inForceOf(row);
	if (live) return { jobId: live.jobId, receipt: live.receipt };
	const v = row.verify;
	return v?.receipt ? { jobId: v.jobId, receipt: v.receipt } : null;
}

/**
 * Whether a verdict is a STOP: a failed check on the plan, which (checks are fail-closed) kept the
 * deploy from changing anything. Two failing verdicts are not stops: a deploy that went through on an
 * exception (the report keeps its failure, packages/core/verify/override.go, and the receipt records
 * the exception) and a report judged after an apply (`phase: "applied"`), whose apply already ran.
 */
export function isStopVerdict(v: EvidenceEnvRow["verify"]): boolean {
	if (!v || v.verdict !== "fail") return false;
	if (v.report.phase === "applied") return false;
	return !v.receipt?.receipt.exception;
}

/** Whether the row's latest plan or deploy was stopped by a failed check. */
export function isStopped(row: EvidenceEnvRow): boolean {
	return isStopVerdict(row.verify);
}

/** Whether the row's last drift check found changes outside Alethia. */
export function isDrifted(row: EvidenceEnvRow): boolean {
	return Boolean(row.drift && !row.drift.inSync);
}

/**
 * Every State facet value the row is in (never empty: a row in none of the others `matches`).
 * `altered`: the shown receipt no longer matches its signature (decided on the server).
 */
export function stateKeysOf(row: EvidenceEnvRow, exceptions: readonly EvidenceWaiver[], altered = false): StateKey[] {
	const keys: StateKey[] = [];
	if (isStopped(row)) keys.push("stopped");
	if (altered) keys.push("altered");
	if (isDrifted(row)) keys.push("drift");
	if (exceptions.length > 0) keys.push("exception");
	if (!row.verify) keys.push("never");
	if (keys.length === 0) keys.push("matches");
	return keys;
}

/**
 * The one marker the row carries under Needs attention, the most urgent first; null when in line.
 * `altered`: the shown receipt no longer matches its signature (decided on the server).
 */
export function attentionOf(
	row: EvidenceEnvRow,
	exceptions: readonly EvidenceWaiver[],
	now: number,
	altered = false,
): Attention | null {
	if (row.destroyed) return null;
	if (isStopped(row)) return "stopped";
	if (altered) return "altered";
	if (isDrifted(row)) return "drifted";
	if (exceptions.some((w) => isEnding(w, now))) return "ending";
	if (!row.verify) return "never";
	return null;
}

/** The rank of each marker in the list order; in-line rows come after every marker. */
const ATTENTION_RANK: Record<Attention, number> = { stopped: 0, altered: 1, drifted: 2, ending: 3, never: 4 };
const IN_LINE_RANK = 9;

/** How much of a name the sort text carries — far above any real name, under the cursor's bound. */
const SORT_NAME_MAX = 512;

/** Production first, then staging, then development, then anything else. */
const STAGE_RANK: Record<string, number> = { production: 0, staging: 1, development: 2 };

/**
 * A row's position in the list, as ONE string compared byte-wise (the keyset text mode's
 * comparator): its attention rank, its stage rank, then `project / environment` lower-cased.
 * Tie-broken by the environment id, it is the total order the `evidence.page` cursor walks, so a page
 * cut and the client's order cannot disagree about which row comes next.
 */
export function envSortText(row: EvidenceEnvRow, attention: Attention | null): string {
	const rank = attention ? ATTENTION_RANK[attention] : IN_LINE_RANK;
	const stage = STAGE_RANK[row.stage] ?? 3;
	const name = `${row.projectName} / ${row.environmentName}`.toLowerCase().slice(0, SORT_NAME_MAX);
	return `${rank}${stage} ${name}`;
}

/** The list order over two rows: {@link envSortText} byte-wise, then the environment id. */
export function compareEnvRows(
	a: { sortText: string; environmentId: string },
	b: { sortText: string; environmentId: string },
): number {
	const byText = compareSortText(a.sortText, b.sortText);
	if (byText !== 0) return byText;
	return a.environmentId < b.environmentId ? -1 : a.environmentId > b.environmentId ? 1 : 0;
}

/** Whether a row matches the free-text search (project, environment, region, cloud). */
export function matchesSearch(row: EvidenceEnvRow, search: string): boolean {
	const q = search.trim().toLowerCase();
	if (!q) return true;
	return [row.projectName, row.environmentName, row.region, row.provider ?? ""]
		.join(" ")
		.toLowerCase()
		.includes(q);
}

/** Human stage label (capitalized). */
export function stageLabel(stage: string): string {
	return stage.charAt(0).toUpperCase() + stage.slice(1);
}
