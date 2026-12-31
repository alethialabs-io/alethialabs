// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What one approval kind declares about itself (beta seams, #10663). A kind is one thing a person can
// be asked to approve: today the four approval operations (lib/approvals/types.ts APPROVAL_OPERATIONS),
// and the stubs of the kinds the beta lanes add. Each kind is one file beside this one, registered in
// ./index.ts; the request (lib/approvals/request.ts) and the decision (lib/approvals/decide.ts) ask the
// kind instead of branching on its name.
//
// Import-free at runtime, so a kind module can be read anywhere the approvals code is.

/** The facts of the reviewed plan job a kind checks before an approval is recorded against it. */
export interface ApprovalPlanFacts {
	id: string;
	destroy_plan: boolean;
}

/** What a kind declares. Every hook is optional: a kind without it behaves as if it returned nothing. */
export interface ApprovalKind {
	/** The kind's name: the `operation` an approval of this kind is recorded with. */
	name: string;
	/**
	 * Why `plan` cannot be approved for this kind, or null when it can. Asked by requestApproval after
	 * the policy checks and before the plan's status, digest and verification are read.
	 */
	planRefusal?: (plan: ApprovalPlanFacts) => string | null;
	/**
	 * Present when approving needs the person to type the target's name (an environment's or a
	 * project's): the refusal said when what they typed does not match.
	 */
	decisionConfirmation?: { mismatchMessage: string };
}
