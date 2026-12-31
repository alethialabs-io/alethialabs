// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `destroy` approval kind: tearing an environment down. Moved unchanged out of
// lib/approvals/request.ts and lib/approvals/decide.ts by the beta seams change (#10663).

import type { ApprovalKind } from "./kind";

/** A destroy: approved against a destroy plan only, and only by typing the environment's name. */
export const DESTROY_KIND: ApprovalKind = {
	name: "destroy",
	// The plan's kind is part of what is approved: a destroy tears down exactly a destroy plan (the
	// runner checks the same, apps/runner/internal/agent/plan_binding.go).
	planRefusal: (plan) =>
		plan.destroy_plan
			? null
			: `Plan ${plan.id} is not a destroy plan. A destroy is approved against a destroy plan of the environment: queue one, wait for it to succeed, then request the approval for it.`,
	decisionConfirmation: { mismatchMessage: "Type the environment's name to approve its destroy." },
};
