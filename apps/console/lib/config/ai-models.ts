// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The model picker's data, apart from `./ai` so a client component can read it without bundling the
// provider SDKs (`@ai-sdk/anthropic`, `@ai-sdk/openai`) and the e2e mock model that `./ai` imports to
// RESOLVE a key. Every signed-in page used to ship those through the agent store (#9475).

/** The providers wired directly (own API keys, no gateway). */
export type ProviderId = "anthropic" | "openai";

export interface AiModel {
	/** Canonical `provider/native-id` key (also the ledger/cost/analytics key). */
	id: string;
	/** The product name (used for metering/analytics; NOT shown in the composer picker). */
	name: string;
	provider: ProviderId;
	/** Intent label shown in the picker instead of the product name ("Fast" / "Thinking"). */
	label: string;
	/** One-line description of the intent, shown under the label. */
	blurb: string;
}

/**
 * Curated, user-selectable models (the agent model picker). An allowlist so a
 * client-supplied `model` can't inject an arbitrary key. Index 0 is the default.
 * Native ids (Haiku 4.5 = cheapest tool-capable model; Sonnet 4.6 = opt-in upgrade).
 */
export const AI_MODELS: AiModel[] = [
	{
		id: "anthropic/claude-haiku-4-5",
		name: "Claude Haiku 4.5",
		provider: "anthropic",
		label: "Fast",
		blurb: "Quick answers for everyday questions",
	},
	{
		id: "anthropic/claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		provider: "anthropic",
		label: "Thinking",
		blurb: "Deeper reasoning for complex work",
	},
];
