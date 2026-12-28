// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a request's FRAME depends on, read once from its sheet: the band a serious waiting request
// carries, and how the full review opens for its route skeleton. Plain functions, no "use client", so
// the review route's server layout and the client panes share one rule.

import type { ApprovalSheet } from "@/lib/rpc/procedures/approvals";

/** The parts of a request's sheet its frame is decided by. */
export interface SheetFrame {
	approval: Pick<ApprovalSheet["approval"], "status" | "operation" | "environment_stage" | "note">;
}

/** The band a serious waiting request carries: a destroy (or delete) above a production one. */
export function bandOf(data: SheetFrame): "destroy" | "production" | null {
	const { approval } = data;
	if (approval.status !== "pending") return null;
	if (approval.operation === "destroy" || approval.operation === "delete_project") return "destroy";
	return approval.environment_stage === "production" ? "production" : null;
}

/**
 * How one request's full review opens, for `/approvals/{id}`'s route skeleton (RUBRIC B2): the parts
 * of the page whose presence moves or adds a whole block, which the skeleton cannot guess.
 *
 * - `band`: the full-width band above everything — without it every block lands one band higher;
 * - `note`: the Conversation tab's first event quotes the requester's note in a dashed box, the only
 *   block beside the readiness box; without a note there is one column, with one there are two;
 * - `pending`: a request that waits keeps the readiness box (rows, digest, decision) at the side;
 *   a decided one keeps only the digest.
 */
export interface ReviewOpening {
	band: boolean;
	note: boolean;
	pending: boolean;
}

/** The opening of the request `data` describes. */
export function reviewOpeningOf(data: SheetFrame): ReviewOpening {
	return { band: bandOf(data) !== null, note: Boolean(data.approval.note), pending: data.approval.status === "pending" };
}
