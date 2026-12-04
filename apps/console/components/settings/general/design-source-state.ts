// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What "Where the design lives" says about a ui → git switch that waits (GIT-G7b, #6937; canvas
// section 7, artboard "waiting for first sync (cancellable)"), as a pure function of the management
// state's `switch` (lib/management-mode/switch.ts `SwitchStatus`). The client branches on the status,
// never on a sentence.

import type { StatusTier } from "@repo/ui/status-badge";
import type { ManagementState } from "@/lib/management-mode/switch";

/** A waiting switch, as the section draws it. */
export interface SwitchView {
	title: string;
	sentence: string;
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
	const file = management.path ?? "the design file";
	const n = waiting.pull_request_number;
	const pr = n === null ? "the pull request" : `#${n}`;
	const pullRequestUrl = n !== null && management.repository ? `https://github.com/${management.repository}/pull/${n}` : null;
	const going: Omit<SwitchView, "sentence"> = { title: "Switching to git", tone: "pending", tier: "pending", refused: false, pullRequestUrl };
	const stopped: Omit<SwitchView, "sentence"> = { title: "Not switched", tone: "failed", tier: "failed", refused: true, pullRequestUrl };
	switch (waiting.status) {
		case "opening_pull_request":
			return { ...going, sentence: `Opening the pull request that adds ${file}.` };
		case "awaiting_merge":
			return { ...going, sentence: `Pull request ${pr} opened, adding ${file}. Waiting for ${pr} to merge; then the first sync must plan no change.` };
		case "syncing":
			return { ...going, sentence: `${pr} merged. The first sync is planning ${file}; it must plan no change.` };
		case "pull_request_not_opened":
			return { ...stopped, sentence: `The pull request adding ${file} was not opened. Cancel the switch and start it again.` };
		case "pull_request_closed":
			return { ...stopped, sentence: `${pr} was closed without merging. Cancel the switch, then start it again if you still want it.` };
		case "sync_not_started":
			return { ...stopped, sentence: `${pr} merged, but its first sync could not be started.` };
		case "refused":
			return { ...stopped, sentence: `${pr} merged, but ${file} doesn't match the design here, so the project was not switched.` };
	}
}
