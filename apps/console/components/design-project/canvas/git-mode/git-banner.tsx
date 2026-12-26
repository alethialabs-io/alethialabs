"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The git-managed board's banner (GIT-G7b, #6937; canvas section 1): where the design lives, and
// whether the board is synced with it.
//
//   Managed in git · acme/shop-infra@main · alethia.yaml · ● Synced 3f9c2e1   Edits here … | View file
//
// It is drawn in the board's top-centre region, under the toolbar, beside the other things that have
// to be said in place. A UI-managed board draws nothing here.

import { GitBranch } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { GitBoardState, GitLastMerge } from "@/lib/rpc/procedures/canvas";
import {
	type BannerState,
	bannerState,
	bannerView,
	type DesignTarget,
	designTarget,
	fileUrl,
	pullRequestUrl,
} from "./git-board-state";
import { PullRequestsList } from "./pull-requests-list";
import { gitBoardKey, useGitBoard } from "./use-git-board";

/** A link that leaves the console for GitHub: it navigates, it does not act. */
function GitHubLink({ href, children }: { href: string; children: string }) {
	return (
		<Button
			variant="ghost"
			size="sm"
			className="h-6 px-2 text-ui-sm"
			render={<a href={href} target="_blank" rel="noreferrer" />}
		>
			{children}
		</Button>
	);
}

/**
 * The banner's link for `state`: the file it shows, or — while a merge syncs or after its sync failed —
 * that sync's "Alethia sync" check when the sync recorded it, else the merged pull request.
 */
function bannerLink(state: BannerState, target: DesignTarget, lastMerge: GitLastMerge | null): { href: string; label: string } | null {
	if (!target.repository) return null;
	switch (state.kind) {
		case "synced":
			return { href: fileUrl(target.repository, state.sha, target.path), label: "View file" };
		case "never-synced":
			return { href: fileUrl(target.repository, target.branch, target.path), label: "View file" };
		case "syncing":
		case "failed":
			if (lastMerge?.checkUrl && lastMerge.mergeSha === state.mergeSha) return { href: lastMerge.checkUrl, label: "View check" };
			return { href: pullRequestUrl(target.repository, state.pullRequest), label: `View #${state.pullRequest}` };
	}
}

/** The banner for a git-managed project's state; nothing for a UI-managed one. */
export function GitBannerView({ projectId, state }: { projectId: string; state: GitBoardState }) {
	const formatLocale = useFormatLocale();
	const t = useTranslations("design.gitBanner");
	// The action is loaded when pressed: its module graph is the git loop's (see changeset-sink.ts).
	const retry = useActionMutation(async (input: { projectId: string }) => {
		const { retrySync } = await import("@/app/server/actions/git/management-mode");
		return retrySync(input);
	}, {
		invalidates: [gitBoardKey()],
		outcome: { on: "elsewhere", say: () => "Sync queued again" },
	});
	const target = designTarget(state.management);
	if (!target) return null;
	const banner = bannerState(state.management);
	const view = bannerView(banner, target, state.lastMerge, undefined, formatLocale, (sha, when) =>
		when ? t("syncedAt", { sha, when }) : t("synced", { sha }),
	);
	const link = bannerLink(banner, target, state.lastMerge);

	return (
		<div
			data-slot="git-banner"
			data-state={banner.kind}
			className="pointer-events-auto flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 border border-border bg-card px-2.5 py-1.5 text-ui-sm"
		>
			<GitBranch aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
			<span className="font-medium">Managed in git</span>
			<span aria-hidden className="text-muted-foreground">
				·
			</span>
			<span className="font-mono">
				{target.repository ?? "repository unavailable"}@{target.branch}
			</span>
			<span aria-hidden className="text-muted-foreground">
				·
			</span>
			<span className="font-mono">{target.path}</span>
			<span aria-hidden className="text-muted-foreground">
				·
			</span>
			{/* The status is the live region: a sync that starts or ends is announced once, in the
			    words on screen. */}
			<span role="status" aria-live="polite" className="flex items-center gap-1.5">
				<StatusBadge status={banner.kind} tier={view.tier} showLabel={false} aria-hidden />
				<span className="font-mono">{view.status}</span>
			</span>
			{view.detail && <span className="min-w-0 text-muted-foreground">{view.detail}</span>}
			<span className="ml-auto flex items-center gap-1">
				<PullRequestsList path={target.path} pullRequests={state.pullRequests} />
				{link && <GitHubLink href={link.href}>{link.label}</GitHubLink>}
				{banner.kind === "failed" && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="h-6 px-2 text-ui-sm"
						pending={retry.isPending}
						onClick={() => retry.submit({ projectId })}
					>
						{retry.isPending ? "Retrying sync" : "Retry sync"}
					</Button>
				)}
			</span>
		</div>
	);
}

/** The banner of the board's project, read from `canvas.gitBoard`; nothing until it answers. */
export function GitBanner({ projectId }: { projectId: string }) {
	const state = useGitBoard(projectId);
	if (!state) return null;
	return <GitBannerView projectId={projectId} state={state} />;
}
