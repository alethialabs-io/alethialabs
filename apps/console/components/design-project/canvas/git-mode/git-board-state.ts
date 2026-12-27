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
//   - the latest change render (`change`: rendering, opened, refused) and the change pull request
//     still open on GitHub (`open`, with its conflict status and its "Alethia plan" lines) — the BAR;
//   - the board's own draft: how many changes are staged, and whether it moved since it was sent.
//
// The signed-off canvas (management/design/git-board-g7b-2026-12-02) is the copy deck: each sentence
// below is the one an artboard shows, with the example names (acme/shop-infra, main, alethia.yaml)
// replaced by the project's own. The client branches on the codes (`ChangePullRequestRefusal`, the
// sync status), never on a sentence.

import type { StatusTier } from "@repo/ui/status-badge";
import type { ChangePullRequestRefusal } from "@/lib/git/change-pr/outcome";
import type {
	GitBoardState,
	GitDesignPullRequest,
	GitLastMerge,
	GitMergeEnvironment,
	GitOpenChange,
	GitPlanLine,
} from "@/lib/rpc/procedures/canvas";
import { formatDate } from "@repo/format";
import { countOf, planCountsSentence } from "../review/changeset-status";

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

/**
 * The "synced" status words for a commit and, when the sync recorded it, how long ago — in English
 * unless the banner passes the interface language's wording (`design.gitBanner`).
 */
export type SyncedStatus = (sha: string, when: string | null) => string;

/** The English "synced" status: "Synced 3f9c2e1", or "Synced 3f9c2e1 · 2 hours ago". */
const ENGLISH_SYNCED: SyncedStatus = (sha, when) => (when ? `Synced ${sha} · ${when}` : `Synced ${sha}`);

/** What the banner says for `state` on `target`, with what the last merge's sync recorded. */
export function bannerView(
	state: BannerState,
	target: DesignTarget,
	lastMerge: GitLastMerge | null = null,
	/** Words the sync's time ("2 hours ago"): a component passes `useRelativeTime()`, tests a fixed clock. */
	relative: (at: string) => string = (at) => formatDate(at, "date", "UTC"),
	syncedStatus: SyncedStatus = ENGLISH_SYNCED,
): BannerView {
	switch (state.kind) {
		case "synced": {
			// "Synced 3f9c2e1 · 2 hours ago" once the sync recorded when; the commit alone before that.
			const when = lastMerge?.syncedAt && lastMerge.mergeSha === state.sha ? relative(lastMerge.syncedAt) : null;
			return {
				tier: "active",
				status: syncedStatus(shortSha(state.sha), when),
				detail: "Edits here, in your editor or from an agent become pull requests.",
			};
		}
		case "syncing":
			return {
				tier: "pending",
				status: `Syncing ${shortSha(state.mergeSha)}`,
				detail: `from #${state.pullRequest}. The board shows ${boardCommit(state.boardSha)} until the sync finishes.`,
			};
		case "failed": {
			// The check's own sentence for the reason, when the sync recorded one for this merge.
			const reason =
				lastMerge?.failure && lastMerge.mergeSha === state.mergeSha ? lastMerge.failure.text : "The merged file could not be synced.";
			return {
				tier: "failed",
				status: `Sync failed at ${shortSha(state.mergeSha)}`,
				detail: `${reason} The board still shows ${boardCommit(state.boardSha)}, so it and the file on ${target.branch} differ until a sync succeeds.`,
			};
		}
		case "never-synced":
			return {
				tier: "idle",
				status: "Not synced yet",
				detail: "Pull requests from this board open after the first sync of the file.",
			};
	}
}

// ── after the merge ─────────────────────────────────────────────────────────────────────────

/** A route's short word and dot, for the merged chip and its lines (canvas section 6). */
const ROUTE_VIEW: Record<GitMergeEnvironment["route"], { label: string; tier: StatusTier }> = {
	deploying: { label: "Deploying", tier: "pending" },
	deploying_approved: { label: "Deploying", tier: "pending" },
	planning: { label: "Planning", tier: "pending" },
	awaiting_approval: { label: "Awaiting approval", tier: "idle" },
	not_queued: { label: "Not queued", tier: "disabled" },
	approved_not_queued: { label: "Not queued", tier: "disabled" },
	plan_failed: { label: "Plan failed", tier: "failed" },
	rejected: { label: "Rejected", tier: "failed" },
	approval_lapsed: { label: "Approval lapsed", tier: "disabled" },
	deployed: { label: "Deployed", tier: "active" },
	deploy_failed: { label: "Deploy failed", tier: "failed" },
};

/** One environment's line after a merge: its word and dot, and the check's sentence. */
export function mergeLineView(line: GitMergeEnvironment): { label: string; tier: StatusTier } {
	return ROUTE_VIEW[line.route];
}

/** The merged chip: "#42 merged · Syncing", "… · Deploying production", "… · 1 deployed · 1 failed". */
export interface MergeSummary {
	label: string;
	tier: StatusTier;
	/** True when an environment waits for a person in the console. */
	awaitingApproval: boolean;
}

/** The merged chip for the last merge, or null when there is nothing to say (failed: the banner says it). */
export function mergeSummary(lastMerge: GitLastMerge | null, banner: BannerState): MergeSummary | null {
	if (!lastMerge) return null;
	const head = `#${lastMerge.number} merged`;
	if (banner.kind === "syncing" && banner.pullRequest === lastMerge.number) {
		return { label: `${head} · Syncing`, tier: "pending", awaitingApproval: false };
	}
	if (lastMerge.outcome === "no_change" || lastMerge.outcome === "switched") {
		return { label: `${head} · No change to deploy`, tier: "active", awaitingApproval: false };
	}
	if (lastMerge.outcome !== "synced" || lastMerge.environments.length === 0) return null;
	const routes = lastMerge.environments.map((e) => e.route);
	const awaitingApproval = routes.includes("awaiting_approval");
	if (awaitingApproval) return { label: `${head} · Awaiting approval`, tier: "idle", awaitingApproval };
	const deploying = lastMerge.environments.filter((e) => e.route === "deploying" || e.route === "deploying_approved");
	if (deploying.length > 0) {
		return { label: `${head} · Deploying ${deploying.map((e) => e.environment).join(", ")}`, tier: "pending", awaitingApproval };
	}
	if (routes.includes("planning")) return { label: `${head} · Planning`, tier: "pending", awaitingApproval };
	const deployed = routes.filter((r) => r === "deployed").length;
	const failed = routes.filter((r) => ROUTE_VIEW[r].tier === "failed").length;
	const parts = [...(deployed > 0 ? [`${deployed} deployed`] : []), ...(failed > 0 ? [`${failed} failed`] : [])];
	const rest = routes.length - deployed - failed;
	if (rest > 0) parts.push(`${rest} not deployed`);
	return { label: `${head} · ${parts.join(" · ")}`, tier: failed > 0 ? "failed" : rest > 0 ? "disabled" : "active", awaitingApproval };
}

// ── the bar ─────────────────────────────────────────────────────────────────────────────────

/**
 * The bar of a git-managed board:
 *
 *   - `idle`      — nothing staged, no change pull request open: the board matches the file.
 *   - `staged`    — changes are staged and no change pull request is open.
 *   - `rendering` — the file is being written from the staged changes; the pull request opens next.
 *   - `opened`    — a change pull request is open.
 *   - `conflict`  — it is open, and its file moved under it (`base_moved`, `component_conflict`,
 *                   `target_moved`, GIT-G9b): the way forward is the person's.
 */
export type GitBarKind = "idle" | "staged" | "rendering" | "opened" | "conflict";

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
	/** Its plan check, summed up; null when no pull request is open. */
	plan: PlanCheck | null;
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
	open: GitBoardState["open"];
	/** True while a merge is being synced: the board's file is about to move. */
	syncing: boolean;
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

/**
 * Where a pull request's "Alethia plan" check stands, summed over its environments:
 *
 *   - `waiting`     — the loop has not planned this head yet.
 *   - `planning`    — an environment's plan is queued or running.
 *   - `failed`      — a plan failed, or its verification did.
 *   - `not-planned` — no environment was planned (skipped or superseded).
 *   - `passed`      — every planned environment planned and none failed.
 */
export type PlanCheck = "waiting" | "planning" | "failed" | "not-planned" | "passed";

/** The plan check of `lines`. */
export function planCheck(lines: readonly GitPlanLine[]): PlanCheck {
	if (lines.length === 0) return "waiting";
	if (lines.some((l) => l.status === "queued" || l.status === "running")) return "planning";
	if (lines.some((l) => l.status === "failed" || (l.status === "succeeded" && l.verdict === "fail"))) return "failed";
	if (lines.every((l) => l.status === "skipped" || l.status === "superseded")) return "not-planned";
	return "passed";
}

/** The words and dot of a plan check, as the bar's chip says it. */
export const PLAN_CHECK_VIEW: Record<PlanCheck, { label: string; tier: StatusTier }> = {
	waiting: { label: "Plan pending", tier: "idle" },
	planning: { label: "Planning", tier: "pending" },
	failed: { label: "Plan failed", tier: "failed" },
	"not-planned": { label: "Not planned", tier: "disabled" },
	passed: { label: "Plan passed", tier: "active" },
};

/** One environment's line of the plan popover: its status word, dot and detail. */
export interface PlanLineView {
	environment: string;
	status: string;
	tier: StatusTier;
	detail: string | null;
}

/** What the verify verdict adds to a planned line. */
const VERDICT_TEXT: Record<string, string> = {
	pass: "verified",
	warn: "verified with warnings",
	fail: "verification failed",
	not_evaluable: "not verifiable",
};

/** The popover's line for one environment's plan. */
export function planLineView(line: GitPlanLine): PlanLineView {
	const base = { environment: line.environment, detail: null };
	switch (line.status) {
		case "queued":
			return { ...base, status: "Queued", tier: "idle" };
		case "running":
			return { ...base, status: "Planning", tier: "pending" };
		case "failed":
			return { ...base, status: "Failed", tier: "failed" };
		case "skipped":
		case "superseded":
			return { ...base, status: "Not planned", tier: "disabled" };
		case "succeeded": {
			const parts = [
				...(line.counts ? [planCountsSentence(line.counts)] : []),
				...(line.verdict && VERDICT_TEXT[line.verdict] ? [VERDICT_TEXT[line.verdict]] : []),
			];
			const failed = line.verdict === "fail";
			return {
				...base,
				status: failed ? "Failed" : "Planned",
				tier: failed ? "failed" : "active",
				detail: parts.length > 0 ? parts.join(" · ") : null,
			};
		}
	}
}

/** The popover's closing sentence for a plan check. */
export function planFooter(check: PlanCheck, number: number): string {
	switch (check) {
		case "failed":
			return "Change the staged cards and update the pull request, or push a fix to the branch on GitHub.";
		case "passed":
			return `Merging #${number} deploys it if the merge counts as the approval. Otherwise an approval request appears here.`;
		case "planning":
		case "waiting":
			return "Alethia plans each changed environment on the pull request itself.";
		case "not-planned":
			return "No environment was planned on this pull request.";
	}
}

/** The open change pull request, as the bar links it. */
function openPullRequest(open: GitOpenChange | null): { number: number; url: string } | null {
	return open ? { number: open.number, url: open.url } : null;
}

/** The disabled reason of Update while the components in conflict are as they were. */
export const RESOLVE_CONFLICT_FIRST = "Edit or discard the changes to the components in conflict first.";

/**
 * The bar's state while the open change pull request is in conflict with its file (GIT-G9b), or null
 * when it is not. `base_moved` is the latest render's refusal: the board's file moved, so the update
 * waits for the sync, then goes ahead from the new file.
 */
function conflictOf(
	facts: GitBarFacts,
	open: GitOpenChange,
): Pick<GitBarState, "kind" | "label" | "detail" | "tier" | "plan" | "primary"> | null {
	const base: Pick<GitBarState, "kind" | "tier" | "plan"> = { kind: "conflict", tier: "failed", plan: planCheck(open.plan) };
	if (open.conflict === "target_moved") {
		return {
			...base,
			label: `#${open.number} · Old file`,
			detail: null,
			primary: {
				action: "open",
				label: "Open new pull request",
				disabledReason: `Close #${open.number} on GitHub first: Alethia keeps one change pull request open per project.`,
			},
		};
	}
	if (open.conflict === "component_conflict") {
		return {
			...base,
			label: `#${open.number} · ${countOf(open.names.length, "conflict")}`,
			detail: null,
			primary: {
				action: "update",
				label: "Update pull request",
				disabledReason: facts.draftMoved ? null : RESOLVE_CONFLICT_FIRST,
			},
		};
	}
	const refused = renderRefusal(facts.change);
	if (open.conflict === "base_moved" || refused?.reason === "base_moved") {
		return {
			...base,
			label: `#${open.number} · ${facts.target.branch} moved`,
			detail: countOf(facts.staged, "staged change"),
			primary: {
				action: "update",
				label: "Update pull request",
				disabledReason: facts.syncing ? `The board is syncing the new ${fileName(facts.target.path)}.` : null,
			},
		};
	}
	return null;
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
			plan: null,
			jobId: facts.change.jobId,
			primary: { action: "wait", label: "Opening pull request…", disabledReason: null },
			canDiscard: false,
		};
	}

	const open = facts.open;
	const pullRequest = openPullRequest(open);
	if (open && pullRequest) {
		const conflict = conflictOf(facts, open);
		if (conflict) return { ...conflict, pullRequest, jobId: null, canDiscard: staged > 0 };
		const update = staged > 0 && facts.draftMoved;
		const plan = planCheck(open.plan);
		return {
			kind: "opened",
			label: `#${open.number}`,
			detail: update ? `${countOf(staged, "staged change")} since it was opened` : null,
			tier: PLAN_CHECK_VIEW[plan].tier,
			pullRequest,
			plan,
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
			plan: null,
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
		plan: null,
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

/** A component a refusal or a conflict names (`<environment>/<kind>[/<name>]`), split into its parts. */
export function parseComponentName(name: string): { environment: string; kind: string; name: string } | null {
	const [environment, kind, ...rest] = name.split("/");
	if (!environment || !kind) return null;
	return { environment, kind, name: rest.join("/") };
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

// ── pull requests from anywhere (canvas section 8) ──────────────────────────────────────────

/** Where an open pull request on the design file came from, as its row says it. */
export function pullRequestOrigin(pr: GitDesignPullRequest): string {
	const { attribution } = pr;
	switch (attribution.source) {
		case "board":
			return "from this board";
		case "cli":
			return "from the CLI";
		case "mcp":
			return `from ${attribution.agent?.name ?? "an agent"}`;
		case "rescan":
			return "re-scan";
		case "push":
			return "pushed to a branch";
		case null:
			if (pr.kind === "proposal") return "switch to git";
			if (pr.kind === "change") return "from Alethia";
			return "pushed to a branch";
	}
}

/**
 * Who opened it, as the row names them: the member Alethia's writer acted for; else the GitHub author
 * with the member that login is linked to; a bot or an unlinked login says so.
 */
export function pullRequestAuthor(pr: GitDesignPullRequest): { text: string; linked: boolean } {
	if (pr.openedForName) return { text: pr.openedForName, linked: true };
	const login = pr.author.login;
	if (!login) return { text: "Alethia app", linked: true };
	if (pr.author.memberName) return { text: `@${login} (${pr.author.memberName})`, linked: true };
	if (login.endsWith("[bot]")) return { text: `@${login} · a bot`, linked: false };
	return { text: `@${login} · not linked to a member`, linked: false };
}

/** The advisory agent a pull request's body names, worded as unverified; null when none. */
export function advisoryAgentText(pr: GitDesignPullRequest): string | null {
	const agent = pr.attribution.advisoryAgent;
	return agent ? `says it was written by ${agent.name} (not verified)` : null;
}
