"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// After the merge (GIT-G7b, #6937; canvas section 6): the last merged pull request's result, kept on
// the idle bar as a quiet chip until the next edit.
//
//   Matches alethia.yaml 8d41b07 | ● #42 merged · Deploying production  ▸  production  ● Deploying
//                                                                           the merge was the approval
//
// Each line is the "Alethia sync" check's own sentence for that environment's road (ROUTE_TEXT), with
// why the merge did not count as the approval when it did not (BLOCKER_TEXT). An environment waiting
// for a person links to the console's approvals.

import Link from "next/link";
import { Button } from "@repo/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { StatusBadge } from "@repo/ui/status-badge";
import type { GitLastMerge } from "@/lib/rpc/procedures/canvas";
import { orgHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { type MergeSummary, mergeLineView } from "./git-board-state";

/** The last merge's chip and, on press, each environment's road after it. */
export function MergeChip({ merge, summary }: { merge: GitLastMerge; summary: MergeSummary }) {
	const orgSlug = useActiveOrgSlug();
	return (
		<Popover>
			<PopoverTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="xs"
						data-testid="git-merge-chip"
						aria-label={`${summary.label}. Show each environment.`}
					/>
				}
			>
				<StatusBadge status="merged" tier={summary.tier} showLabel={false} aria-hidden />
				{summary.label}
			</PopoverTrigger>
			<PopoverContent side="top" align="center" className="w-[min(440px,calc(100vw-2rem))] space-y-3 p-3 text-ui-sm">
				<p className="font-medium">#{merge.number} merged and synced</p>
				{merge.environments.length === 0 ? (
					<p className="text-muted-foreground">The merge changed no environment, so nothing is deployed.</p>
				) : (
					<ul className="space-y-2" aria-label="After the merge, by environment">
						{merge.environments.map((line) => {
							const view = mergeLineView(line);
							return (
								<li key={line.environment} className="space-y-0.5">
									<div className="flex items-center gap-2">
										<span className="w-28 shrink-0 truncate font-mono text-ui-xs">{line.environment}</span>
										<StatusBadge status={line.route} tier={view.tier} showLabel={false} aria-hidden />
										<span>{view.label}</span>
									</div>
									<p className="pl-30 text-muted-foreground">
										{line.text}
										{line.blockers.length > 0 ? ` (${line.blockers.join("; ")})` : ""}
									</p>
								</li>
							);
						})}
					</ul>
				)}
				<div className="flex flex-wrap gap-1">
					{summary.awaitingApproval && (
						<Button size="sm" className="h-7 text-xs" render={<Link href={`${orgHref(orgSlug)}/~/approvals`} />}>
							Review and approve
						</Button>
					)}
					{merge.checkUrl && (
						<Button
							variant="outline"
							size="sm"
							className="h-7 text-xs"
							render={<a href={merge.checkUrl} target="_blank" rel="noreferrer" />}
						>
							View check
						</Button>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}
