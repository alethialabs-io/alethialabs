"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The changeset bar of a git-managed board (GIT-G7b, #6937; canvas sections 2, 3 and 5).
//
// Where a UI-managed board's bar leads to a plan and a deploy, this one leads to a pull request:
//
//   nothing staged     ● Matches alethia.yaml 3f9c2e1                      Open pull request (disabled)
//   staged             ● 2 staged changes · 1 added · 1 edited   Discard | Review changes | Open pull request
//   rendering          ● Writing alethia.yaml from 3f9c2e1 …     View job | Opening pull request…
//   pull request open  ● #42 open                                  Discard | Review changes | View on GitHub
//                        … and, with the draft moved since:                    Update pull request
//
// It has no Save: a save writes the component tables, which a git-managed project refuses. The plan is
// not run here either — it runs on the pull request as its "Alethia plan" check. A refusal is a notice
// above the bar, in the canvas's words (`refusalNotice`), never a toast: the person reads it next to the
// button they pressed, and it stays until they act on it.

import { AlertTriangle, X } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Separator } from "@repo/ui/separator";
import { StatusBadge } from "@repo/ui/status-badge";
import { DiscardPrompt } from "@/components/confirm/use-unsaved-guard";
import { useClaimStagedOperations } from "@/components/design-project/canvas/inspector-shell/staged-operations";
import { graphToForm } from "@/components/design-project/canvas/graph/graph-to-form";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import { type PullRequestInput, usePullRequestSink } from "@/lib/canvas/store/changeset-sink";
import { draftRevision } from "@/lib/canvas/store/derive";
import { useBoardActions, useDesignNodes, usePendingChanges, useSubject } from "@/lib/canvas/store/use-board";
import type { ChangePullRequestRefusal } from "@/lib/git/change-pr/outcome";
import type { GitBoardState } from "@/lib/rpc/procedures/canvas";
import { orgHref } from "@/lib/routing";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { designSaveSchema } from "@/lib/validations/project-form.schema";
import { countOf, summarizeChanges } from "../review/changeset-status";
import { JobLink } from "../review/job-link";
import { reviewIssues } from "../review/review-issues";
import { SHORTCUT_CANVAS_REVIEW_PLAN } from "../toolbar/canvas-keys";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import { configName } from "@/components/design-project/canvas/graph/node-config";
import {
	bannerState,
	componentLabel,
	type DesignTarget,
	gitBarState,
	mergeSummary,
	parseComponentName,
	type RefusalNotice,
	refusalNotice,
	renderRefusal,
} from "./git-board-state";
import { MergeChip } from "./merge-chip";
import { PlanChip } from "./plan-chip";
import { GitReviewView } from "./git-review-view";
import { useSentRevision } from "./sent-revision";
import { gitBoardKey } from "./use-git-board";

/** The disabled reason of the bar's primary when the draft cannot be staged as it is. */
const FIX_ISSUES_FIRST = "Fix the issues in the design first. The issues button lists them.";

/** A refusal the open call itself answered with, before any render. */
interface StartRefusal {
	reason: ChangePullRequestRefusal;
	names: string[];
}

/** The notice above the bar: a refusal in the canvas's words, with the next steps it offers. */
function RefusalNoticeCard({
	notice,
	jobId,
	connectorsHref,
	onTryAgain,
	onDiscard,
	onDismiss,
	locate,
	onShow,
}: {
	notice: RefusalNotice;
	jobId: string | null;
	connectorsHref: string;
	onTryAgain: () => void;
	onDiscard: () => void;
	onDismiss: () => void;
	/** The card on this board a named component is, or null when it is not drawn here. */
	locate: (name: string) => string | null;
	/** Opens a card on the board. */
	onShow: (nodeId: string) => void;
}) {
	return (
		<div
			role="alert"
			data-testid="git-refusal-notice"
			data-reason={notice.reason}
			className="pointer-events-auto w-[min(560px,calc(100%-1.5rem))] space-y-2 border border-border bg-card p-3 text-ui-sm shadow-[0_2px_10px_rgba(0,0,0,0.10)]"
		>
			<div className="flex items-start gap-2">
				<AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
				<div className="min-w-0 flex-1 space-y-1">
					{notice.title && <p className="font-medium">{notice.title}</p>}
					<p>{notice.sentence}</p>
				</div>
				<Button type="button" variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={onDismiss}>
					<X aria-hidden className="size-3.5" />
				</Button>
			</div>
			{notice.names.length > 0 && (
				<ul className="space-y-1 pl-6">
					{notice.names.map((name) => {
						const nodeId = locate(name);
						return (
							<li key={name} className="flex items-center gap-2">
								<span className="min-w-0 flex-1 font-mono text-ui-xs">{componentLabel(name)}</span>
								{nodeId && (
									<Button
										type="button"
										variant="ghost"
										size="xs"
										aria-label={`Show ${componentLabel(name)} on the board`}
										onClick={() => onShow(nodeId)}
									>
										Show on board
									</Button>
								)}
							</li>
						);
					})}
				</ul>
			)}
			{notice.footer && <p className="pl-6 text-muted-foreground">{notice.footer}</p>}
			{notice.steps.length > 0 && (
				<div className="flex flex-wrap gap-1 pl-6">
					{notice.steps.includes("connectors") && (
						<Button variant="outline" size="sm" className="h-7 text-xs" render={<a href={connectorsHref} />}>
							Open GitHub in Connectors
						</Button>
					)}
					{notice.steps.includes("view-job") && jobId && (
						<JobLink jobId={jobId} className="h-7 text-xs">
							View job
						</JobLink>
					)}
					{notice.steps.includes("discard") && (
						<Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={onDiscard}>
							Discard
						</Button>
					)}
					{notice.steps.includes("try-again") && (
						<Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={onTryAgain}>
							Try again
						</Button>
					)}
				</div>
			)}
		</div>
	);
}

interface GitChangesBarProps {
	projectId: string;
	environmentId: string | null;
	environmentName: string;
	/** The board's git state; the project is git-managed. */
	state: GitBoardState;
	target: DesignTarget;
	/** Clears the environment's staged rows on the server, after the board has reverted. */
	onDiscard?: () => void;
	/** A discard is in flight: the bar's actions wait for it. */
	discarding?: boolean;
}

/** The bar of a git-managed board and, when it is open, its review view beside it. */
export function GitChangesBar({
	projectId,
	environmentId,
	environmentName,
	state,
	target,
	onDiscard,
	discarding,
}: GitChangesBarProps) {
	const board = useBoard();
	const { discard } = useBoardActions();
	const changes = usePendingChanges();
	const designNodes = useDesignNodes();
	const subject = useSubject();
	const orgSlug = useActiveOrgSlug();
	const reviewOpen = useStore(board.view, (s) => s.review.open);
	const reviewButton = useRef<HTMLButtonElement>(null);
	const [askingToDiscard, setAskingToDiscard] = useState(false);
	const [startRefusal, setStartRefusal] = useState<StartRefusal | null>(null);
	const [dismissed, setDismissed] = useState<string | null>(null);
	const sink = usePullRequestSink();
	const { sent, record } = useSentRevision(projectId, environmentId);
	// Staged add-on operations are listed in the review here too, so the rail draws no second control.
	useClaimStagedOperations();

	const issueCount = useMemo(() => reviewIssues(designNodes).length, [designNodes]);
	// What gates a send is whether the draft STAGES (the save schema: a project with no cloud account
	// yet stages too), not the review's issue count, which also counts what only a deploy needs.
	const stageable = useMemo(() => designSaveSchema.safeParse(graphToForm(designNodes)).success, [designNodes]);
	const revision = draftRevision(designNodes);
	const bar = gitBarState({
		target,
		lastSyncedSha: state.management.last_synced_sha,
		staged: changes.length,
		summary: summarizeChanges(changes, []),
		change: state.change,
		open: state.open,
		syncing: bannerState(state.management).kind === "syncing",
		draftMoved: sent !== revision,
	});
	const reviewVisible = reviewOpen && subject === null;
	// The last merge's result stays on the idle bar until the next edit (canvas section 6).
	const merged = mergeSummary(state.lastMerge, bannerState(state.management));

	const open = useActionMutation((input: PullRequestInput & { revision: string }) => sink.open(input), {
		outcome: { on: "screen" },
		invalidates: [gitBoardKey()],
		onSuccess: (data, variables) => {
			if (data.ok) {
				setStartRefusal(null);
				record(variables.revision);
				return;
			}
			setStartRefusal({ reason: data.reason, names: data.kinds ?? [] });
		},
	});

	const submitOpen = open.submit;
	/** Stages the draft and opens (or updates) the change pull request. */
	const openPullRequest = useCallback(() => {
		const nodes = board.document.getState().designNodes;
		const parsed = designSaveSchema.safeParse(graphToForm(nodes));
		// The button says why; a design that does not stage is never sent.
		if (!parsed.success) return;
		setStartRefusal(null);
		setDismissed(null);
		submitOpen({ projectId, environmentId, design: parsed.data, revision: draftRevision(nodes) });
	}, [board, projectId, environmentId, submitOpen]);

	const openReview = useCallback(() => {
		const view = board.view.getState();
		view.setSubject(null);
		view.openReview();
	}, [board]);
	const closeReview = useCallback(() => {
		board.view.getState().closeReview();
		reviewButton.current?.focus();
	}, [board]);
	const toggleReview = useCallback(() => {
		if (reviewVisible) closeReview();
		else openReview();
	}, [reviewVisible, closeReview, openReview]);
	useShortcut(SHORTCUT_CANVAS_REVIEW_PLAN, openReview);

	/** Puts the board back to the synced design, then clears what the server had staged. */
	const discardAll = () => {
		discard();
		onDiscard?.();
		setStartRefusal(null);
	};

	// What the notice above the bar is about, newest first: the open call's own refusal, the latest
	// render's, or the open pull request's conflict (G9b). Each is dismissed by its own key, so a new one
	// shows again.
	const rendered = renderRefusal(state.change);
	const conflicted =
		state.open && (state.open.conflict === "component_conflict" || state.open.conflict === "target_moved")
			? state.open
			: null;
	const candidate: { key: string; reason: ChangePullRequestRefusal; names: string[]; jobId: string | null } | null =
		startRefusal
			? { key: "start", ...startRefusal, jobId: null }
			: rendered
				? { key: `job:${rendered.jobId}`, ...rendered }
				: conflicted && conflicted.conflict !== "none" && conflicted.conflict !== "base_moved"
					? { key: `pr:${conflicted.number}:${conflicted.conflict}`, reason: conflicted.conflict, names: conflicted.names, jobId: null }
					: null;
	const refusal = candidate && candidate.key !== dismissed ? candidate : null;
	const notice = refusal ? refusalNotice(refusal.reason, target, refusal.names) : null;

	/** The card on this board a conflict or refusal names, when it is in the environment on screen. */
	const locate = useCallback(
		(name: string) => {
			const parsed = parseComponentName(name);
			if (!parsed || parsed.environment !== environmentName) return null;
			const node = designNodes.find((n) => {
				const def = NODE_REGISTRY[n.data.kind];
				if (def.schemaKey !== parsed.kind) return false;
				return def.cardinality !== "array" || configName(n.data) === parsed.name;
			});
			return node?.id ?? null;
		},
		[designNodes, environmentName],
	);
	const showOnBoard = useCallback(
		(nodeId: string) => board.view.getState().setSubject({ kind: "node", id: nodeId }, "configure"),
		[board],
	);
	const busy = Boolean(discarding) || open.isPending;
	const primaryReason =
		bar.primary.disabledReason ?? (!stageable && bar.primary.action !== "view" ? FIX_ISSUES_FIRST : null);

	return (
		<div className="pointer-events-none absolute inset-0 z-[var(--z-raised)] flex overflow-hidden">
			<div className="relative min-w-0 flex-1">
				<div className="absolute bottom-4 left-1/2 flex w-full -translate-x-1/2 flex-col items-center gap-2">
					{notice && refusal && (
						<RefusalNoticeCard
							notice={notice}
							jobId={refusal.jobId}
							connectorsHref={`${orgHref(orgSlug)}/~/connectors?connect=github`}
							onTryAgain={openPullRequest}
							onDiscard={() => setAskingToDiscard(true)}
							onDismiss={() => {
								setStartRefusal(null);
								setDismissed(refusal.key);
							}}
							locate={locate}
							onShow={showOnBoard}
						/>
					)}
					<div
						role="group"
						aria-label="Changes and pull request"
						data-testid="git-changes-bar"
						data-state={bar.kind}
						className="pointer-events-auto flex max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-none border border-border bg-card/95 p-1 shadow-[0_2px_10px_rgba(0,0,0,0.10)] backdrop-blur"
					>
						<div role="status" aria-live="polite" className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-sm">
							<StatusBadge status={bar.kind} tier={bar.tier} showLabel={false} aria-hidden className="shrink-0" />
							<span className="whitespace-nowrap font-medium">{bar.label}</span>
							{bar.kind === "idle" && merged && state.lastMerge && <MergeChip merge={state.lastMerge} summary={merged} />}
							{bar.pullRequest && bar.plan && state.open && (
								<PlanChip
									number={bar.pullRequest.number}
									url={bar.pullRequest.url}
									check={bar.plan}
									lines={state.open.plan}
								/>
							)}
							{bar.detail && (
								<span className="hidden truncate text-ui-sm text-muted-foreground sm:inline">
									{bar.detail}
								</span>
							)}
						</div>

						<Separator orientation="vertical" className="h-5" />

						{issueCount > 0 && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="h-8 text-xs"
								aria-label={`${countOf(issueCount, "issue")} in the design. Open the review to see ${issueCount === 1 ? "it" : "them"}.`}
								onClick={openReview}
							>
								<AlertTriangle aria-hidden className="size-3.5" />
								{countOf(issueCount, "issue")}
							</Button>
						)}

						{bar.canDiscard && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-8 text-xs"
								aria-busy={Boolean(discarding)}
								disabled={busy}
								onClick={() => setAskingToDiscard(true)}
							>
								Discard
							</Button>
						)}

						{bar.kind === "rendering" && bar.jobId && (
							<JobLink jobId={bar.jobId} variant="ghost" className="h-8 text-xs">
								View job
							</JobLink>
						)}

						{bar.kind !== "rendering" && bar.kind !== "idle" && (
							<Button
								ref={reviewButton}
								type="button"
								variant="ghost"
								size="sm"
								className="h-8 text-xs"
								aria-expanded={reviewVisible}
								onClick={toggleReview}
							>
								Review changes
							</Button>
						)}

						{bar.primary.action === "view" && bar.pullRequest ? (
							<Button
								size="sm"
								className="h-8 text-xs"
								render={<a href={bar.pullRequest.url} target="_blank" rel="noreferrer" />}
							>
								{bar.primary.label}
							</Button>
						) : (
							<DisabledReason reason={primaryReason}>
								<Button
									type="button"
									size="sm"
									className="h-8 text-xs"
									pending={bar.primary.action === "wait" || open.isPending}
									disabled={busy}
									onClick={openPullRequest}
								>
									{open.isPending ? "Opening pull request…" : bar.primary.label}
								</Button>
							</DisabledReason>
						)}
					</div>
				</div>
			</div>

			{reviewVisible && <GitReviewView environmentName={environmentName} path={target.path} onClose={closeReview} />}

			<DiscardPrompt
				open={askingToDiscard}
				onKeep={() => setAskingToDiscard(false)}
				onDiscard={() => {
					setAskingToDiscard(false);
					discardAll();
				}}
				title="Discard staged changes?"
				description={`This puts the board back to ${target.path} as it was last synced and drops ${countOf(changes.length, "staged change")}. This can't be undone.`}
				confirmLabel="Discard"
			/>
		</div>
	);
}
