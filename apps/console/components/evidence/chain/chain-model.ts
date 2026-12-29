// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What an environment's chain of custody says, derived from its list row (SPEC §1): the truth
// sentence, the one primary action for its state, and the ordered steps. Pure — no React, no words:
// it returns keys and values, and `env-chain.tsx` turns them into the interface language, so the
// derivation is unit-tested without rendering.
//
// TWO CHAINS, NEVER MIXED (S1, S5). The row carries the latest attempt (`verify`: the newest PLAN or
// DEPLOY with a verdict) and the apply in force (`applied`: the newest successful DEPLOY that sealed a
// receipt, with the approval that admitted it when one did). When the latest attempt stopped on a
// failed check it changed nothing, so the page draws the attempt AND, under it, the chain of what still
// runs. Otherwise the chain is the apply in force (else the latest plan, when nothing was applied). The
// approval step is drawn only when an approval was recorded: a console deploy needs none, and a step
// that cannot be true is not drawn at all rather than drawn empty.

import type { EvidenceApproval, EvidencePlan } from "@/lib/queries/evidence";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import type { DriftDetail, SignedReceipt, VerifyControlResult, VerifyReport } from "@/types/jsonb.types";
import { type InForce, inForceOf, isEnding, isStopVerdict, soonestEnding } from "../evidence-derive";

/** The one primary action a state offers (SPEC §1 table). */
export type PrimaryAction = "seeFailed" | "reviewChanges" | "reviewException" | "previewDeploy";

/** Which sentence leads the chain. */
export type TruthKey =
	| "stopped"
	| "drifted"
	| "ending"
	| "never"
	| "destroyed"
	| "appliedSigned"
	| "appliedUnsigned"
	| "appliedAltered"
	| "planPassed"
	| "planWarned"
	| "planNotEvaluable";

/** A step's node: what the dot draws and what a screen reader is told in words. */
export type StepNode = "done" | "warn" | "stop" | "break" | "ghost";

/** One step of the chain. */
export type ChainStep =
	| {
			kind: "planned";
			node: StepNode;
			at: string;
			jobId: string;
			digest: string | null;
			/** The plan job, who planned it and what it changes — when the read names the plan (S5). */
			plan: EvidencePlan | null;
	  }
	| {
			kind: "checkedBefore";
			node: StepNode;
			at: string;
			report: VerifyReport;
			/** The control that stopped the deploy (the first failure), for the stop sentence. */
			failed: VerifyControlResult | null;
			exceptionJobId: string | null;
	  }
	| { kind: "notHappened"; node: "ghost"; step: "approval" | "apply" }
	| { kind: "approved"; node: StepNode; at: string | null; by: string | null; approval: EvidenceApproval }
	| { kind: "noApproval"; node: StepNode; at: string; by: string | null }
	| { kind: "applied"; node: StepNode; at: string; jobId: string; receipt: SignedReceipt }
	| { kind: "checkedAfter"; node: StepNode; at: string | null; report: VerifyReport; rejudged: string[] }
	| { kind: "afterNotRecorded"; node: "ghost" }
	| {
			kind: "keptChecking";
			node: StepNode;
			at: string;
			/** On a drifted environment: this step holds only the checks that matched, before the break. */
			matchedOnly: boolean;
	  }
	| { kind: "neverChecked"; node: "ghost" }
	| { kind: "driftBreak"; node: "break"; at: string; count: number; resources: DriftDetail[] };

/** Everything the right pane draws for one environment. */
export interface ChainModel {
	truth: TruthKey;
	/** When the truth sentence's date is (the apply, the plan, the drift check). */
	truthAt: string | null;
	/** When the apply in force was applied, for the sentences that name it; null when nothing was. */
	appliedAt?: string | null;
	primary: PrimaryAction | null;
	steps: ChainStep[];
	/**
	 * When the latest attempt stopped: the chain of the apply that still runs, drawn under it (S1).
	 * Empty when nothing was applied with a receipt, or when the attempt did not stop.
	 */
	stillRuns: ChainStep[];
	/** When the apply that still runs was applied (for its heading). */
	stillRunsAt: string | null;
	/** The exception that ends first, when one is in force. */
	exceptionJobId: string | null;
	/** The first failing control of the latest attempt, when the deploy stopped. */
	failed: VerifyControlResult | null;
}

/** The plan-time report: the one sealed into the receipt, else the job's own when it was judged on the plan. */
export function planReport(row: EvidenceListRow): VerifyReport | null {
	const v = row.verify;
	if (!v) return null;
	if (v.receipt) return v.receipt.receipt.report;
	return v.report.phase === "applied" ? null : v.report;
}

/** The first control with a failing status in a report, or null. */
export function firstFailure(report: VerifyReport | null): VerifyControlResult | null {
	return report?.controls.find((c) => c.status === "fail") ?? null;
}

/** The node a verdict draws: a failure stops, a warning or a gap warns, a pass is done. */
function verdictNode(verdict: VerifyReport["verdict"]): StepNode {
	if (verdict === "fail") return "stop";
	if (verdict === "pass") return "done";
	return "warn";
}

/**
 * The controls that could not be judged on the plan and passed after the apply (OIDC-001's deferred
 * trust, packages/core/verify/README.md) — named on the "Checked after apply" step. Returns ids.
 */
export function rejudgedAfterApply(before: VerifyReport | null, after: VerifyReport): string[] {
	if (!before) return [];
	const deferred = new Set(before.controls.filter((c) => c.status === "not_evaluable").map((c) => c.id));
	return after.controls.filter((c) => deferred.has(c.id) && c.status === "pass").map((c) => c.id);
}

/** The steps of an apply: approved (when recorded), applied, checked after apply. */
function appliedSteps(live: InForce, before: VerifyReport | null, nodeOf: (verdict: VerifyReport["verdict"]) => StepNode): ChainStep[] {
	const steps: ChainStep[] = [];
	// Always a step: an approval recorded, or "No approval needed" in words — a console deploy needs
	// none (deploy permission is the gate), and a chain with the step missing reads as a gap.
	steps.push(
		live.approval
			? { kind: "approved", node: "done", at: live.approval.decidedAt, by: live.approval.approvedBy, approval: live.approval }
			: { kind: "noApproval", node: "done", at: live.at, by: live.appliedBy },
	);
	steps.push({ kind: "applied", node: "done", at: live.at, jobId: live.jobId, receipt: live.receipt });
	const post = live.receipt.receipt.post_apply;
	if (!post) {
		// A receipt sealed before post-apply checks existed: said, not left out.
		steps.push({ kind: "afterNotRecorded", node: "ghost" });
	} else {
		steps.push({
			kind: "checkedAfter",
			node: nodeOf(post.verdict),
			at: post.evaluated_at ?? null,
			report: post.report,
			rejudged: rejudgedAfterApply(before, post.report),
		});
	}
	return steps;
}

/** The whole chain of the apply in force: planned, checked before apply, the apply's steps, drift. */
function inForceSteps(row: EvidenceListRow, live: InForce, exceptionJobId: string | null): ChainStep[] {
	const sealed = live.receipt.receipt;
	const before = sealed.report;
	// A failure that went through on a sealed exception is a warning on this chain, never a stop.
	const excepted = (verdict: VerifyReport["verdict"]): StepNode =>
		sealed.exception && verdict === "fail" ? "warn" : verdictNode(verdict);
	return [
		{
			kind: "planned",
			node: "done",
			at: live.plan?.at ?? sealed.evaluated_at ?? live.at,
			jobId: live.plan?.jobId ?? live.jobId,
			digest: sealed.plan_sha256 || null,
			plan: live.plan,
		},
		{
			kind: "checkedBefore",
			node: excepted(before.verdict),
			at: sealed.evaluated_at ?? live.at,
			report: before,
			failed: firstFailure(before),
			exceptionJobId: sealed.exception ? exceptionJobId : null,
		},
		...appliedSteps(live, before, excepted),
		...driftSteps(row),
	];
}

/**
 * The chain as it stood at the end of a past day (SPEC §2.6), from an "as of" read's row: planned,
 * checked before apply, approved, applied and signed. Later applies and drift checks are left out, so
 * the steps after the apply are not drawn. Empty when nothing had been applied by then.
 */
export function asOfSteps(row: EvidenceListRow): ChainStep[] {
	const live = inForceOf(row);
	if (!live) return [];
	const exceptionJobId = soonestEnding(row.exceptions)?.jobId ?? row.exceptions[0]?.jobId ?? null;
	return inForceSteps(row, live, exceptionJobId).filter(
		(s) => s.kind === "planned" || s.kind === "checkedBefore" || s.kind === "approved" || s.kind === "noApproval" || s.kind === "applied",
	);
}

/** The drift step: kept checking, or the break, or nothing when drift was never checked. */
function driftSteps(row: EvidenceListRow): ChainStep[] {
	const drift = row.drift;
	if (!drift) return [{ kind: "neverChecked", node: "ghost" }];
	if (!drift.inSync) {
		return [
			{ kind: "keptChecking", node: "done", at: drift.scannedAt, matchedOnly: true },
			{ kind: "driftBreak", node: "break", at: drift.scannedAt, count: drift.drifted, resources: drift.details },
		];
	}
	return [{ kind: "keptChecking", node: "done", at: drift.scannedAt, matchedOnly: false }];
}

/** Derives the chain for one environment row at `now` (epoch ms). */
export function chainModel(row: EvidenceListRow, now: number): ChainModel {
	const model = deriveChain(row, now);
	return { ...model, appliedAt: row.destroyed ? null : (inForceOf(row)?.at ?? null) };
}

/** The chain without the apply date (see {@link chainModel}). */
function deriveChain(row: EvidenceListRow, now: number): ChainModel {
	const v = row.verify;
	const ending = soonestEnding(row.exceptions);
	const exceptionJobId = ending?.jobId ?? row.exceptions[0]?.jobId ?? null;
	const none = { stillRuns: [], stillRunsAt: null };

	if (row.destroyed) {
		return { truth: "destroyed", truthAt: null, primary: null, steps: [], exceptionJobId: null, failed: null, ...none };
	}
	const live = inForceOf(row);
	if (!v && !live) {
		return { truth: "never", truthAt: null, primary: "previewDeploy", steps: [], exceptionJobId: null, failed: null, ...none };
	}

	// The latest attempt stopped before apply: draw the attempt, then what still runs.
	if (v && isStopVerdict(v)) {
		const before = planReport(row);
		const failed = firstFailure(before);
		const steps: ChainStep[] = [
			{ kind: "planned", node: "done", at: v.receipt?.receipt.evaluated_at ?? v.evaluatedAt, jobId: v.jobId, digest: v.receipt?.receipt.plan_sha256 || v.planSha || null, plan: v.plan ?? null },
		];
		if (before) {
			steps.push({ kind: "checkedBefore", node: "stop", at: v.evaluatedAt, report: before, failed, exceptionJobId: null });
		}
		// Checks are fail-closed: nothing after the check ran. Said in words, not left blank.
		steps.push({ kind: "notHappened", node: "ghost", step: "approval" });
		steps.push({ kind: "notHappened", node: "ghost", step: "apply" });
		return {
			truth: "stopped",
			truthAt: v.evaluatedAt,
			primary: "seeFailed",
			steps,
			exceptionJobId,
			failed,
			stillRuns: live ? inForceSteps(row, live, exceptionJobId) : [],
			stillRunsAt: live?.at ?? null,
		};
	}

	const drift = row.drift;
	const drifted = Boolean(drift && !drift.inSync);
	const endingSoon = Boolean(ending && isEnding(ending, now));
	const primary: PrimaryAction | null = drifted ? "reviewChanges" : endingSoon ? "reviewException" : null;

	if (live) {
		// A receipt that no longer matches its signature leads, before drift: there is no proven apply
		// for drift to be measured against (the list ranks the row the same way, evidence-derive.ts).
		// The drift is still said, in the line under it, and drawn in the chain.
		const altered = live.receipt.algorithm === "ed25519" && Boolean(row.signature && !row.signature.verified);
		const truth: TruthKey = altered
			? "appliedAltered"
			: drifted
				? "drifted"
				: endingSoon
					? "ending"
					: live.receipt.algorithm === "none"
						? "appliedUnsigned"
						: "appliedSigned";
		const truthAt = altered ? live.at : drifted ? (drift?.scannedAt ?? null) : endingSoon ? (ending?.expiry ?? null) : live.at;
		return { truth, truthAt, primary, steps: inForceSteps(row, live, exceptionJobId), exceptionJobId, failed: null, ...none };
	}

	// Nothing applied with a receipt: the latest plan's chain.
	if (!v) {
		return { truth: "never", truthAt: null, primary: "previewDeploy", steps: [], exceptionJobId: null, failed: null, ...none };
	}
	const before = planReport(row);
	const steps: ChainStep[] = [
		{ kind: "planned", node: "done", at: v.receipt?.receipt.evaluated_at ?? v.evaluatedAt, jobId: v.jobId, digest: v.receipt?.receipt.plan_sha256 || v.planSha || null, plan: v.plan ?? null },
	];
	if (before) {
		steps.push({
			kind: "checkedBefore",
			node: verdictNode(before.verdict),
			at: v.evaluatedAt,
			report: before,
			failed: null,
			exceptionJobId: v.receipt?.receipt.exception || row.exceptions.length > 0 ? exceptionJobId : null,
		});
	}
	steps.push(...driftSteps(row));
	const truth: TruthKey = drifted
		? "drifted"
		: endingSoon
			? "ending"
			: v.verdict === "pass"
				? "planPassed"
				: v.verdict === "warn"
					? "planWarned"
					: "planNotEvaluable";
	const truthAt = drifted ? (drift?.scannedAt ?? null) : endingSoon ? (ending?.expiry ?? null) : v.evaluatedAt;
	return { truth, truthAt, primary, steps, exceptionJobId, failed: null, ...none };
}
