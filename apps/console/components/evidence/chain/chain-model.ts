// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What an environment's chain of custody says, derived from its list row (SPEC §1): the truth
// sentence, the one primary action for its state, and the ordered steps. Pure — no React, no words:
// it returns keys and values, and `env-chain.tsx` turns them into the interface language, so the
// derivation is unit-tested without rendering.
//
// ON TODAY'S DATA (build plan PR 2). The row carries the latest PLAN/DEPLOY that has a verdict, its
// signed receipt, the drift posture and the exceptions in force. So the chain draws what those hold:
// Planned (the receipt's plan digest), Checked before apply (the receipt's plan report, else the
// job's), Applied (a DEPLOY's receipt: runner, key), Checked after apply (the receipt's `post_apply`)
// and Kept checking (the drift posture). The approval step and "still runs what was approved on …"
// need the chain read (S1 + S5) and are not drawn until it ships — a step that cannot be true is not
// drawn at all, rather than drawn empty.

import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import type { DriftDetail, SignedReceipt, VerifyControlResult, VerifyReport } from "@/types/jsonb.types";
import { isEnding, soonestEnding } from "../evidence-derive";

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
	| { kind: "planned"; node: StepNode; at: string; jobId: string; digest: string | null }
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
	| { kind: "applied"; node: StepNode; at: string; jobId: string; receipt: SignedReceipt }
	| { kind: "checkedAfter"; node: StepNode; at: string | null; report: VerifyReport; rejudged: string[] }
	| { kind: "keptChecking"; node: StepNode; at: string }
	| { kind: "driftBreak"; node: "break"; at: string; count: number; resources: DriftDetail[] };

/** Everything the right pane draws for one environment. */
export interface ChainModel {
	truth: TruthKey;
	/** When the truth sentence's date is (the apply, the plan, the drift check). */
	truthAt: string | null;
	primary: PrimaryAction | null;
	steps: ChainStep[];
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

/** Derives the chain for one environment row at `now` (epoch ms). */
export function chainModel(row: EvidenceListRow, now: number): ChainModel {
	const v = row.verify;
	const ending = soonestEnding(row.exceptions);
	const exceptionJobId = ending?.jobId ?? row.exceptions[0]?.jobId ?? null;
	const before = planReport(row);
	const failed = firstFailure(before);

	if (row.destroyed) {
		return { truth: "destroyed", truthAt: null, primary: null, steps: [], exceptionJobId: null, failed: null };
	}
	if (!v) {
		return {
			truth: "never",
			truthAt: null,
			primary: "previewDeploy",
			steps: [],
			exceptionJobId: null,
			failed: null,
		};
	}

	const steps: ChainStep[] = [];
	const receipt = v.receipt;
	steps.push({
		kind: "planned",
		node: "done",
		at: receipt?.receipt.evaluated_at ?? v.evaluatedAt,
		jobId: v.jobId,
		digest: receipt?.receipt.plan_sha256 ?? null,
	});
	if (before) {
		steps.push({
			kind: "checkedBefore",
			node: verdictNode(before.verdict),
			at: receipt?.receipt.evaluated_at ?? v.evaluatedAt,
			report: before,
			failed,
			exceptionJobId: receipt?.receipt.exception || row.exceptions.length > 0 ? exceptionJobId : null,
		});
	}

	if (v.verdict === "fail") {
		// Checks are fail-closed: nothing after the check ran. Said in words, not left blank.
		steps.push({ kind: "notHappened", node: "ghost", step: "approval" });
		steps.push({ kind: "notHappened", node: "ghost", step: "apply" });
		return { truth: "stopped", truthAt: v.evaluatedAt, primary: "seeFailed", steps, exceptionJobId, failed };
	}

	const applied = v.jobType === "DEPLOY" && receipt !== null;
	if (applied) {
		steps.push({ kind: "applied", node: "done", at: v.evaluatedAt, jobId: v.jobId, receipt });
		const post = receipt.receipt.post_apply;
		if (post) {
			steps.push({
				kind: "checkedAfter",
				node: verdictNode(post.verdict),
				at: post.evaluated_at ?? null,
				report: post.report,
				rejudged: rejudgedAfterApply(before, post.report),
			});
		}
	}

	const drift = row.drift;
	if (drift && !drift.inSync) {
		steps.push({ kind: "driftBreak", node: "break", at: drift.scannedAt, count: drift.drifted, resources: drift.details });
	} else if (drift) {
		steps.push({ kind: "keptChecking", node: "done", at: drift.scannedAt });
	}

	const truth: TruthKey =
		drift && !drift.inSync
			? "drifted"
			: ending && isEnding(ending, now)
				? "ending"
				: applied
					? receipt.algorithm === "none"
						? "appliedUnsigned"
						: row.signature && !row.signature.verified
							? "appliedAltered"
							: "appliedSigned"
					: v.verdict === "pass"
						? "planPassed"
						: v.verdict === "warn"
							? "planWarned"
							: "planNotEvaluable";
	const primary: PrimaryAction | null =
		truth === "drifted" ? "reviewChanges" : truth === "ending" ? "reviewException" : null;
	const truthAt = truth === "drifted" ? (drift?.scannedAt ?? null) : truth === "ending" ? (ending?.expiry ?? null) : v.evaluatedAt;
	return { truth, truthAt, primary, steps, exceptionJobId, failed };
}
