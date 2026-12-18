// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A plain module (no "use client"), because the chooser's loading skeleton — a server component —
// renders the same chips as the chooser, from the same text, so they wrap the same (#6131, B2).

/** Example prompts seeding the agent hero: keys of `projects.create.agent.examples` in the catalogue. */
export const EXAMPLE_PROMPTS = ["inference", "training", "rag"] as const;

/** The text a prompt's chip shows: the part before the em dash. */
export function examplePromptLabel(prompt: string): string {
	return prompt.split(" — ")[0];
}
