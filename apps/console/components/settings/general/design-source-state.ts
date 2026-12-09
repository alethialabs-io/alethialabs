// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What "Where the design lives" says about a ui → git switch that waits (GIT-G7b, #6937; canvas
// section 7, artboard "waiting for first sync (cancellable)"), as a pure function of the management
// state's `switch` (lib/management-mode/switch.ts `SwitchStatus`). The client branches on the status,
// never on a sentence; the sentence itself is a message the component fills in.

import type { StatusTier } from "@repo/ui/status-badge";
import type { ManagementState } from "@/lib/management-mode/switch";

/** The `settings.designSource.switch` message a waiting switch's sentence is. */
export type SwitchSentenceKey =
	| "opening"
	| "awaitingMerge"
	| "syncing"
	| "notOpened"
	| "closed"
	| "syncNotStarted"
	| "refused";

/**
 * A waiting switch, as the section draws it. The words are message keys under
 * `settings.designSource.switch`, filled with the file and the pull request by the component.
 */
export interface SwitchView {
	titleKey: "switching" | "notSwitched";
	sentenceKey: SwitchSentenceKey;
	/** The status word the dot is drawn for. */
	tone: string;
	tier: StatusTier;
	/** True once the switch stopped: the project stays in the console. */
	refused: boolean;
	/** The switch's pull request on GitHub, once there is one. */
	pullRequestUrl: string | null;
}

/** The view of `management`'s waiting switch; null for a project with none (or already in git). */
export function switchView(management: ManagementState): SwitchView | null {
	const waiting = management.switch;
	if (management.mode !== "ui" || !waiting) return null;
	const n = waiting.pull_request_number;
	const pullRequestUrl = n !== null && management.repository ? `https://github.com/${management.repository}/pull/${n}` : null;
	const going: Omit<SwitchView, "sentenceKey"> = { titleKey: "switching", tone: "pending", tier: "pending", refused: false, pullRequestUrl };
	const stopped: Omit<SwitchView, "sentenceKey"> = { titleKey: "notSwitched", tone: "failed", tier: "failed", refused: true, pullRequestUrl };
	switch (waiting.status) {
		case "opening_pull_request":
			return { ...going, sentenceKey: "opening" };
		case "awaiting_merge":
			return { ...going, sentenceKey: "awaitingMerge" };
		case "syncing":
			return { ...going, sentenceKey: "syncing" };
		case "pull_request_not_opened":
			return { ...stopped, sentenceKey: "notOpened" };
		case "pull_request_closed":
			return { ...stopped, sentenceKey: "closed" };
		case "sync_not_started":
			return { ...stopped, sentenceKey: "syncNotStarted" };
		case "refused":
			return { ...stopped, sentenceKey: "refused" };
	}
}
