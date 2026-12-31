// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `deploy` approval kind: applying a reviewed plan to an environment. Moved unchanged out of
// lib/approvals/request.ts by the beta seams change (#10663).

import type { ApprovalKind } from "./kind";

/** A deploy: approved against an apply plan of the environment, never a destroy plan. */
export const DEPLOY_KIND: ApprovalKind = {
	name: "deploy",
	// The plan's kind is part of what is approved: a deploy never applies a teardown (the runner checks
	// the same, apps/runner/internal/agent/plan_binding.go).
	planRefusal: (plan) =>
		plan.destroy_plan
			? `Plan ${plan.id} is a destroy plan, and a deploy never applies a teardown. Plan the environment, then request the approval for that plan.`
			: null,
};
