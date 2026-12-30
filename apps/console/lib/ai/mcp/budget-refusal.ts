// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How a connected agent is told that the organization's AI allowance refused its call: which window
// is used up as a stable code, when it clears, and one next step. The sentence is the guard's own
// (lib/billing/ai-guard.ts), so the console and an agent read the same words.

import "server-only";
import type { AiBudgetError } from "@/lib/billing/ai-guard";
import { McpToolRefusal } from "./served";

/** The code each reason of the guard is answered with. */
const BUDGET_CODE = {
	session: "ai_session_budget_exhausted",
	weekly: "ai_weekly_budget_exhausted",
	out: "ai_credits_exhausted",
	paused: "ai_paused",
	not_enabled: "ai_not_enabled",
} as const satisfies Record<AiBudgetError["reason"], string>;

/**
 * What to do about `err`. Without a reset time the guard knows of no wait that helps, so the step
 * never says to retry. An upgrade is offered only where the guard says it lifts the block.
 */
function nextStep(err: AiBudgetError): string {
	if (err.reason === "not_enabled") return "Ask an organization admin to turn on AI for this organization.";
	const raise = err.upgradable
		? "ask an organization admin to raise the AI plan"
		: "ask an organization admin to raise the per-person AI limit";
	if (err.resetAt === null) {
		return `Do not retry in a loop. Call get_usage with kind ai to see the limits, then ${raise}.`;
	}
	return `Call again with the same idempotency_key at retry_at, or ${raise}.`;
}

/** The refusal an agent gets for `err`. Nothing was queued or charged when the guard threw it. */
export function budgetRefusal(err: AiBudgetError): McpToolRefusal {
	return new McpToolRefusal(BUDGET_CODE[err.reason], err.message, {
		retryAt: err.resetAt,
		nextStep: nextStep(err),
	});
}
