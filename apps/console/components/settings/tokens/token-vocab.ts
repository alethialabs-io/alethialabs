// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the service tokens page uses for what the data model stores (AGT-L2 design §4, final
// copy). The words themselves are the `settings.tokens` messages; one table each here, so the list, the sheet and the created dialog cannot name a scope or a
// state two ways. Pure and client-safe.

import type { ServiceTokenStatus } from "@/lib/agents/service-tokens";
import type { AgentScope } from "@/lib/approvals/scopes";
import type { StatusTier } from "@repo/ui/status-badge";

/**
 * The scopes a new token starts with: Read, and nothing more. Least privilege is the default; every
 * further verb (Plan, Design, Deploy, Destroy) is a box the person ticks on purpose. The mockup's
 * Create shot (05) draws a form already FILLED for a deploy pipeline, not the blank state.
 */
export const DEFAULT_SCOPES: AgentScope[] = ["read"];

/**
 * A token's scopes as the list shows them: "Read, Plan, Deploy". Each scope's name is the
 * `settings.tokens.scopes.<scope>.label` message; the caller hands in the translator.
 */
export function scopeWords(scopes: readonly AgentScope[], label: (scope: AgentScope) => string): string {
	return scopes.map(label).join(", ");
}

/**
 * Each token state as a `StatusBadge`, with an EXPLICIT tier: `expired` and `revoked` are not in
 * `STATUS_TIER`, and the fallback would draw them like an idle runner.
 */
export const TOKEN_STATUS: Record<ServiceTokenStatus, { tier: StatusTier }> = {
	active: { tier: "active" },
	expired: { tier: "disabled" },
	revoked: { tier: "disabled" },
};

/** The expiry choices, in days; `never` is a token with no expiry. 90 days is the default. */
export const EXPIRY_CHOICES = [
	{ value: "30", labelKey: "d30", days: 30 },
	{ value: "90", labelKey: "d90", days: 90 },
	{ value: "365", labelKey: "d365", days: 365 },
	{ value: "never", labelKey: "never", days: undefined },
] as const;

/** One of {@link EXPIRY_CHOICES}' values. */
export type ExpiryChoice = (typeof EXPIRY_CHOICES)[number]["value"];

/** The days an expiry choice stands for; undefined for a token that never expires. */
export function expiryDays(choice: ExpiryChoice): number | undefined {
	return EXPIRY_CHOICES.find((c) => c.value === choice)?.days;
}

/** The three lines under the picker, true whatever is chosen: keys of `settings.tokens.rules`. */
export const PICKER_RULES = ["production", "destroy", "recorded"] as const;
