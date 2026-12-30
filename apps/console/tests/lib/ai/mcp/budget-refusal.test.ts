// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a connected agent is told when the AI allowance refuses its call (lib/ai/mcp/budget-refusal.ts):
// the window as a stable code, the guard's own reset time, and one next step that never tells the
// agent to wait when waiting is not known to help.

import { describe, expect, it } from "vitest";
import { budgetRefusal } from "@/lib/ai/mcp/budget-refusal";
import { toolErrorAnswer } from "@/lib/ai/mcp/tool-error";
import { AiBudgetError } from "@/lib/billing/ai-guard";

const RESET = "2026-12-30T15:00:00.000Z";

describe("budgetRefusal", () => {
	it.each([
		["session", "ai_session_budget_exhausted"],
		["weekly", "ai_weekly_budget_exhausted"],
		["out", "ai_credits_exhausted"],
		["paused", "ai_paused"],
		["not_enabled", "ai_not_enabled"],
	] as const)("answers %s as %s, with the guard's sentence and reset time", (reason, code) => {
		expect(toolErrorAnswer(budgetRefusal(new AiBudgetError("Why.", reason, RESET, true)))).toMatchObject({
			error: code,
			message: "Why.",
			retry_at: RESET,
		});
	});

	it("says to call again at the reset time, or to raise the plan", () => {
		const { next_step } = toolErrorAnswer(budgetRefusal(new AiBudgetError("Why.", "session", RESET, true)));
		expect(next_step).toContain("retry_at");
		expect(next_step).toContain("raise the AI plan");
	});

	it("does not offer an upgrade for a per-person limit", () => {
		const { next_step } = toolErrorAnswer(budgetRefusal(new AiBudgetError("Why.", "weekly", RESET, false)));
		expect(next_step).toContain("per-person AI limit");
		expect(next_step).not.toContain("AI plan");
	});

	it("never says to retry when there is no reset time", () => {
		const answer = toolErrorAnswer(budgetRefusal(new AiBudgetError("Why.", "session", null, true)));
		expect(answer.retry_at).toBeNull();
		expect(answer.next_step).toMatch(/^Do not retry/);
	});
});
