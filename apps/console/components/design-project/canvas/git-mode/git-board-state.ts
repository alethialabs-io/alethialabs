// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a git-managed board SAYS (GIT-G7b, #6937), as pure functions over values.
//
// A git-managed project's design is a file (`design_path` on `design_branch` of its design
// repository). The board shows the design at `last_synced_sha`, stages edits as it does anywhere
// else, and sends them on as a pull request. Three facts decide every sentence here:
//
//   - the management state (`canvas.gitBoard` → `management`): where the file lives, the commit the
//     board shows, and where the last merge's sync stands — the BANNER;
//   - the latest change pull request (`change`, `changeState`): rendering, opened, or refused — the BAR;
//   - the board's own draft: how many changes are staged, and whether it moved since it was sent.
//
// The signed-off canvas (management/design/git-board-g7b-2026-12-02) is the copy deck: each sentence
// below is the one an artboard shows, with the example names (acme/shop-infra, main, alethia.yaml)
// replaced by the project's own. The client branches on the codes (`ChangePullRequestRefusal`, the
// sync status), never on a sentence.

import type { StatusTier } from "@repo/ui/status-badge";
import type { ChangePullRequestRefusal } from "@/lib/git/change-pr/outcome";
import type { GitBoardState } from "@/lib/rpc/procedures/canvas";
import { countOf } from "../review/changeset-status";

/** Where a git-managed project's design lives, as the banner and the notices name it. */
export interface DesignTarget {
	/** `owner/name`, or null when the repository's row is gone. */
	repository: string | null;
	branch: string;
	path: string;
}

/** The design target of `management`, or null for a project that is not git-managed. */
export function designTarget(management: GitBoardState["management"]): DesignTarget | null {
	if (management.mode !== "git" || management.branch === null || management.path === null) return null;
	return { repository: management.repository, branch: management.branch, path: management.path };
}

/** A commit's short form, as GitHub prints it. */
export function shortSha(sha: string): string {
	return sha.slice(0, 7);
}

/** The web host of every design repository: GitHub Enterprise Server is not offered at beta. */
const GITHUB = "https://github.com";

/** `path` with each segment URL-encoded, the slashes kept. */
function encodePath(path: string): string {
	return path
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/");
}

/** The file `path` of `repository` at `ref` (a commit or a branch), on GitHub. */
export function fileUrl(repository: string, ref: string, path: string): string {
	return `${GITHUB}/${repository}/blob/${encodeURIComponent(ref)}/${encodePath(path)}`;
}

/** Pull request `number` of `repository`, on GitHub. */
export function pullRequestUrl(repository: string, number: number): string {
	return `${GITHUB}/${repository}/pull/${number}`;
}

// ── the banner ──────────────────────────────────────────────────────────────────────────────

/**
 * Where the board stands against its file:
 *
 *   - `synced`       — the board shows the file at `sha`, and the last merge is that commit.
 *   - `syncing`      — a merge (`mergeSha`, from `pullRequest`) is being synced; the board still
 *                      shows `boardSha` until the sync writes the new one.
 *   - `failed`       — the sync of that merge failed; the board and the file differ until a sync
 *                      succeeds (drift kind "file vs database").
 *   - `never-synced` — nothing was ever synced, so there is no file the board is a view of.
 */
export type BannerState =
	| { kind: "synced"; sha: string }
	| { kind: "syncing"; mergeSha: string; pullRequest: number; boardSha: string | null }
	| { kind: "failed"; mergeSha: string; pullRequest: number; boardSha: string | null }
	| { kind: "never-synced" };

/** The banner's state for a git-managed project's management state. */
export function bannerState(management: GitBoardState["management"]): BannerState {
	const last = management.last_sync;
	if (last && last.status === "syncing") {
		return { kind: "syncing", mergeSha: last.merge_sha, pullRequest: last.pull_request_number, boardSha: management.last_synced_sha };
	}
	if (last && last.status === "failed") {
		return { kind: "failed", mergeSha: last.merge_sha, pullRequest: last.pull_request_number, boardSha: management.last_synced_sha };
	}
	if (management.last_synced_sha === null) return { kind: "never-synced" };
	return { kind: "synced", sha: management.last_synced_sha };
}

/** What the banner says for one state: the dot, the status words, and the sentence after them. */
export interface BannerView {
	tier: StatusTier;
	/** "Synced 3f9c2e1", "Syncing 8d41b07", "Sync failed at 8d41b07", "Not synced yet". */
	status: string;
	/** The sentence after the status; null when the status says it all. */
	detail: string | null;
}

/** The board's own commit, as a sentence fragment: "3f9c2e1", or "the design from before". */
function boardCommit(sha: string | null): string {
	return sha ? shortSha(sha) : "the design it had";
}

/** What the banner says for `state` on `target`. */
export function bannerView(state: BannerState, target: DesignTarget): BannerView {
	switch (state.kind) {
		case "synced":
			return {
				tier: "active",
				status: `Synced ${shortSha(state.sha)}`,
				detail: "Edits here, in your editor or from an agent become pull requests.",
			};
		case "syncing":
			return {
				tier: "pending",
				status: `Syncing ${shortSha(state.mergeSha)}`,
				detail: `from #${state.pullRequest}. The board shows ${boardCommit(state.boardSha)} until the sync finishes.`,
			};
		case "failed":
			return {
				tier: "failed",
				status: `Sync failed at ${shortSha(state.mergeSha)}`,
				detail: `The merged file could not be synced. The board still shows ${boardCommit(state.boardSha)}, so it and the file on ${target.branch} differ until a sync succeeds.`,
			};
		case "never-synced":
			return {
				tier: "idle",
				status: "Not synced yet",
				detail: "Pull requests from this board open after the first sync of the file.",
			};
	}
}

// ── the bar ─────────────────────────────────────────────────────────────────────────────────

/**
 * The bar of a git-managed board:
 *
 *   - `idle`      — nothing staged, no change pull request open: the board matches the file.
 *   - `staged`    — changes are staged and no change pull request is open.
 *   - `rendering` — the file is being written from the staged changes; the pull request opens next.
 *   - `opened`    — a change pull request is open.
 */
export type GitBarKind = "idle" | "staged" | "rendering" | "opened";

/** What the bar's primary button does. */
export type GitBarAction = "open" | "update" | "view" | "wait";

/** The bar's state, as it is drawn. */
export interface GitBarState {
	kind: GitBarKind;
	/** The bar's sentence. */
	label: string;
	/** A second, quieter line; null when there is none. */
	detail: string | null;
	tier: StatusTier;
	/** The open change pull request; null when none is open. */
	pullRequest: { number: number; url: string } | null;
	/** The render job, while the file is being written. */
	jobId: string | null;
	/** What the primary button does, its words, and why it cannot be pressed (null when it can). */
	primary: { action: GitBarAction; label: string; disabledReason: string | null };
	/** True when Discard is offered: something is staged and nothing is being written from it. */
	canDiscard: boolean;
}

/** What {@link gitBarState} decides from. */
export interface GitBarFacts {
	target: DesignTarget;
	/** The commit the board shows; null before the first sync. */
	lastSyncedSha: string | null;
	/** How many changes the board's draft holds. */
	staged: number;
	/** What kind they are, in words ("1 added · 1 edited"); empty when nothing is staged. */
	summary: string;
	change: GitBoardState["change"];
	changeState: GitBoardState["changeState"];
	/**
	 * True when the draft differs from the one last sent to the open pull request (or when that is
	 * not known, as after a reload): the bar then offers "Update pull request".
	 */
	draftMoved: boolean;
}

/** The disabled reason of "Open pull request" when nothing is staged. */
export const NOTHING_STAGED = "Nothing is staged.";

/** The basename of a path: "alethia.yaml" for "deploy/alethia.yaml". */
function fileName(path: string): string {
	return path.split("/").at(-1) ?? path;
}

/** The sentence the not_synced refusal shows, and the reason the button gives before the click. */
function notSyncedSentence(target: DesignTarget): string {
	return `${fileName(target.path)} hasn't synced to this project yet, so there is no file to change. Pull requests open after the first sync.`;
}

/** The change pull request `change` opened, while it is still open; null otherwise. */
function openPullRequest(facts: GitBarFacts): { number: number; url: string } | null {
	const { change, changeState } = facts;
	if (!change || change.phase !== "done" || change.status !== "opened") return null;
	// A merged or closed one is history: the sync (or the person) has moved on from it.
	if (changeState === "merged" || changeState === "closed") return null;
	return { number: change.number, url: change.url };
}

/** The bar's state for a git-managed board. */
export function gitBarState(facts: GitBarFacts): GitBarState {
	const { target, staged } = facts;
	const file = fileName(target.path);
	const stagedLabel = countOf(staged, "staged change");

	if (facts.change?.phase === "rendering") {
		const from = facts.lastSyncedSha ? `from ${shortSha(facts.lastSyncedSha)} and ` : "from ";
		return {
			kind: "rendering",
			label: `Writing ${file}`,
			detail: `${from}${stagedLabel}`,
			tier: "pending",
			pullRequest: null,
			jobId: facts.change.jobId,
			primary: { action: "wait", label: "Opening pull request…", disabledReason: null },
			canDiscard: false,
		};
	}

	const open = openPullRequest(facts);
	if (open) {
		const update = staged > 0 && facts.draftMoved;
		return {
			kind: "opened",
			label: `#${open.number} open`,
			detail: update ? `${countOf(staged, "staged change")} since it was opened` : null,
			tier: "pending",
			pullRequest: open,
			jobId: null,
			primary: update
				? { action: "update", label: "Update pull request", disabledReason: null }
				: { action: "view", label: "View on GitHub", disabledReason: null },
			canDiscard: staged > 0,
		};
	}

	if (staged === 0) {
		return {
			kind: "idle",
			label: `Matches ${file}`,
			detail: facts.lastSyncedSha ? shortSha(facts.lastSyncedSha) : "Edit a card to stage a change.",
			tier: "active",
			pullRequest: null,
			jobId: null,
			primary: { action: "open", label: "Open pull request", disabledReason: NOTHING_STAGED },
			canDiscard: false,
		};
	}

	return {
		kind: "staged",
		label: stagedLabel,
		detail: facts.summary || null,
		tier: "pending",
		pullRequest: null,
		jobId: null,
		primary: {
			action: "open",
			label: "Open pull request",
			disabledReason: facts.lastSyncedSha === null ? notSyncedSentence(target) : null,
		},
		canDiscard: true,
	};
}

// ── refusals ────────────────────────────────────────────────────────────────────────────────

/** A next step a refusal notice offers. */
export type RefusalStep = "connectors" | "view-job" | "try-again" | "discard";

/** What the notice above the bar says about a refusal. */
export interface RefusalNotice {
	reason: ChangePullRequestRefusal;
	/** A short first line; null when the sentence stands alone. */
	title: string | null;
	sentence: string;
	/** What it names: components as `<environment>/<kind>[/<name>]`, or the parts of a moved target. */
	names: string[];
	/** A closing line after the names; null when there is none. */
	footer: string | null;
	steps: RefusalStep[];
}

/** The components a refusal names, written as the canvas writes them: "production / databases / orders". */
export function componentLabel(name: string): string {
	return name.split("/").join(" / ");
}

/**
 * The notice for a refused change pull request, in the canvas's words, or null for a refusal the
 * board does not show: `not_git_managed` (the board reloads into UI mode when the mode changed) and
 * `not_found` (the board's own not-found state handles a project that is gone).
 */
export function refusalNotice(
	reason: ChangePullRequestRefusal,
	target: DesignTarget,
	names: readonly string[] = [],
): RefusalNotice | null {
	const file = fileName(target.path);
	const base = { reason, names: [...names], title: null, footer: null, steps: [] };
	switch (reason) {
		case "not_git_managed":
		case "not_found":
			return null;
		case "repository_not_available":
			return {
				...base,
				sentence: `Alethia can't reach ${target.repository ?? "the design repository"}. The repository was removed or the GitHub app installation isn't active.`,
				steps: ["connectors"],
			};
		case "not_synced":
			return { ...base, sentence: notSyncedSentence(target) };
		case "nothing_staged":
			return { ...base, sentence: NOTHING_STAGED };
		case "unsupported_component":
			return {
				...base,
				title: "The pull request wasn't opened",
				sentence: `${file} has no section for ${names.length === 1 ? "one of your staged changes" : "some of your staged changes"}:`,
				footer: `Discard ${names.length === 1 ? "that change" : "those changes"} to open the pull request with the rest. Nothing was written.`,
				steps: ["discard"],
			};
		case "unknown_environment":
			return {
				...base,
				sentence: "A staged change targets an environment this project no longer has.",
				steps: ["discard"],
			};
		case "invalid_staged_row":
			return { ...base, sentence: "A staged change has no name. Name the card, then try again." };
		case "base_moved":
			return {
				...base,
				title: `${target.branch} moved`,
				sentence: `${file} changed on ${target.branch} since the board last synced it, so nothing was pushed.`,
				footer: "When the board has synced the new file, your staged changes are still here and you can update the pull request.",
			};
		case "component_conflict":
			return {
				...base,
				title: "Conflict",
				sentence: `${target.branch} changed the same components as your pull request:`,
				footer: `Your staged changes to these are kept and nothing was overwritten. Check each one against what ${target.branch} now says, edit or discard it, then update the pull request.`,
			};
		case "target_moved":
			return {
				...base,
				title: "File moved",
				sentence: "This project's design file moved while your pull request was open. That pull request changes the old file, so it won't be updated.",
				footer: "Your staged changes are kept. Open a new pull request against the new file, then close the old one on GitHub.",
			};
		case "render_failed":
			return {
				...base,
				sentence: `${file} couldn't be written from your changes. Nothing was pushed.`,
				steps: ["view-job", "try-again"],
			};
		case "github_unavailable":
			return {
				...base,
				sentence: "GitHub didn't accept the commit or couldn't be reached. Nothing was pushed.",
				steps: ["try-again"],
			};
	}
}

/**
 * The refusal the latest render ended with, with what it names; null when it did not end refused.
 * A refusal at the START (before any render) is the open call's own answer, which the bar holds.
 */
export function renderRefusal(
	change: GitBoardState["change"],
): { reason: ChangePullRequestRefusal; names: string[]; jobId: string } | null {
	if (!change || change.phase !== "done" || change.status !== "refused") return null;
	return { reason: change.reason, names: change.names ?? [], jobId: change.jobId };
}
