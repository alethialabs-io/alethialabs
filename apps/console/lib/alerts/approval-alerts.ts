// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Waiting on a person" (alert catalogue #6, `system.approval.waiting`): an approval was asked for —
// an apply, destroy, release or project deletion an agent requested; a promotion parked for
// approval; an access change requested through MCP — and nobody has decided it yet. In a control
// plane agents drive, this is THE event a human must act on.
//
// One alert per approval. It resolves when the approval is decided (approved, rejected, superseded,
// consumed) and, with reason `expired`, when it runs out unanswered — that resolve is told like any
// other, so the requester's team learns the request lapsed. Every function is fire-and-forget: an
// approval write never fails because alerting did.

import { emitAlertEventSafe } from "./emit";
import { resolveAlertSafe } from "./lifecycle";

/** The signal's emit key. */
export const APPROVAL_WAITING_KEY = "system.approval.waiting";

/** The three kinds of approval that wait on a person. */
export type WaitingApprovalKind = "apply" | "promotion" | "access_change";

/** The condition of one approval: its kind and id. */
export function approvalSubject(kind: WaitingApprovalKind, id: string): string {
	return kind === "apply" ? `approval:${id}` : `${kind}:${id}`;
}

/** One approval that is waiting. */
export interface WaitingApproval {
	orgId: string;
	kind: WaitingApprovalKind;
	id: string;
	title: string;
	summary?: string;
	projectId?: string | null;
	environmentId?: string | null;
	promotionId?: string;
}

/** Raises "Waiting on a person" for an approval that was just asked for. */
export function raiseApprovalWaiting(approval: WaitingApproval): void {
	emitAlertEventSafe(approval.orgId, APPROVAL_WAITING_KEY, {
		title: approval.title,
		summary: approval.summary,
		severity: "warning",
		approval_id: approval.kind === "promotion" ? undefined : approval.id,
		promotion_id: approval.promotionId,
		project_id: approval.projectId ?? undefined,
		environment_id: approval.environmentId ?? undefined,
		subject_key: approvalSubject(approval.kind, approval.id),
	});
}

/**
 * Resolves "Waiting on a person" for an approval that was decided (`auto`) or ran out unanswered
 * (`expired`).
 */
export function resolveApprovalWaiting(
	orgId: string,
	kind: WaitingApprovalKind,
	id: string,
	reason: "auto" | "expired" = "auto",
): void {
	resolveAlertSafe(orgId, APPROVAL_WAITING_KEY, approvalSubject(kind, id), reason);
}
