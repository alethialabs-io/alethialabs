"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Pull requests" on the banner (GIT-G7b, #6937; canvas section 8): every open pull request on the
// design file, however it was opened — this board, the CLI, an agent, a push to a branch, a re-scan —
// with its origin, who opened it, and its "Alethia plan" check. The board is where a person sees and
// decides; the edits themselves can come from anywhere (product north star, 2026-12-02).
//
// A row's plan is the loop's own record of the pull request's check (`git_pr_plans`), so the board
// says what GitHub says. Origin and author are display only, never an authorization input.

import { Button } from "@repo/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { StatusBadge } from "@repo/ui/status-badge";
import type { GitDesignPullRequest } from "@/lib/rpc/procedures/canvas";
import {
	advisoryAgentText,
	PLAN_CHECK_VIEW,
	planCheck,
	planLineView,
	pullRequestAuthor,
	pullRequestOrigin,
} from "./git-board-state";

/** One open pull request: its number, plan check, origin, author and environments. */
function PullRequestRow({ pr }: { pr: GitDesignPullRequest }) {
	const check = planCheck(pr.plan);
	const view = PLAN_CHECK_VIEW[check];
	const author = pullRequestAuthor(pr);
	const advisory = advisoryAgentText(pr);
	return (
		<li data-list-item className="space-y-1 border-b border-border py-2 last:border-b-0">
			<div className="flex flex-wrap items-center gap-2">
				<a href={pr.url} target="_blank" rel="noreferrer" className="font-mono font-medium underline-offset-2 hover:underline">
					#{pr.number}
				</a>
				<span className="flex items-center gap-1.5">
					<StatusBadge status={check} tier={view.tier} showLabel={false} aria-hidden />
					{view.label}
				</span>
				<span className="text-muted-foreground">{pullRequestOrigin(pr)}</span>
			</div>
			<p className="text-muted-foreground">
				{author.text}
				{advisory ? ` · ${advisory}` : ""}
			</p>
			{pr.plan.length > 0 && (
				<ul className="space-y-0.5 pl-3" aria-label={`Plan of #${pr.number} by environment`}>
					{pr.plan.map((line) => {
						const row = planLineView(line);
						return (
							<li key={line.environment} className="flex flex-wrap items-center gap-2 text-ui-xs">
								<span className="font-mono">{row.environment}</span>
								<span>{row.status}</span>
								{row.detail && <span className="text-muted-foreground">{row.detail}</span>}
							</li>
						);
					})}
				</ul>
			)}
			{!author.linked && (
				<p className="text-ui-xs text-muted-foreground">
					Merging this needs a console approval: its author isn&apos;t an Alethia member.
				</p>
			)}
		</li>
	);
}

/** The banner's "Pull requests" button and its list. */
export function PullRequestsList({ path, pullRequests }: { path: string; pullRequests: readonly GitDesignPullRequest[] }) {
	return (
		<Popover>
			<PopoverTrigger render={<Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-ui-sm" data-testid="git-pull-requests" />}>
				Pull requests
			</PopoverTrigger>
			<PopoverContent align="end" className="w-[min(480px,calc(100vw-2rem))] space-y-2 p-3 text-ui-sm">
				<p className="font-medium">Pull requests on {path}</p>
				{pullRequests.length === 0 ? (
					<p className="text-muted-foreground">No pull request on {path} is open.</p>
				) : (
					<ul aria-label={`Open pull requests on ${path}`}>
						{pullRequests.map((pr) => (
							<PullRequestRow key={pr.number} pr={pr} />
						))}
					</ul>
				)}
				<p className="text-muted-foreground">
					Every open pull request that changes {path} shows here, however it was opened. Alethia plans each one on the pull
					request itself.
				</p>
			</PopoverContent>
		</Popover>
	);
}
