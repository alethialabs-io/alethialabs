"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The open change pull request's "Alethia plan" check, on the bar (GIT-G7b, #6937; canvas section 3).
//
//   #42 · ● Plan passed  ▸  production  ● Planned   1 to add · 0 to change · 0 to destroy · verified
//                            staging     ◌ Queued
//
// The plan runs on the pull request (founder ruling 2026-12-02); this shows what its check says, per
// environment, from the loop's own rows (`git_pr_plans`), so the board and GitHub say the same thing.

import { Button } from "@repo/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { StatusBadge } from "@repo/ui/status-badge";
import type { GitPlanLine } from "@/lib/rpc/procedures/canvas";
import { PLAN_CHECK_VIEW, type PlanCheck, planFooter, planLineView } from "./git-board-state";

/** The plan check's chip and, on press, its lines per environment. */
export function PlanChip({
	number,
	url,
	check,
	lines,
}: {
	number: number;
	url: string;
	check: PlanCheck;
	lines: readonly GitPlanLine[];
}) {
	const view = PLAN_CHECK_VIEW[check];
	return (
		<Popover>
			<PopoverTrigger
				render={
					<Button
						type="button"
						variant="outline"
						size="xs"
						data-testid="git-plan-chip"
						data-check={check}
						aria-label={`Alethia plan on #${number}: ${view.label}. Show each environment.`}
					/>
				}
			>
				<StatusBadge status={check} tier={view.tier} showLabel={false} aria-hidden />
				{view.label}
			</PopoverTrigger>
			<PopoverContent side="top" align="center" className="w-[min(420px,calc(100vw-2rem))] space-y-3 p-3 text-ui-sm">
				<p className="font-medium">
					#{number} · Alethia plan · {view.label}
				</p>
				{lines.length === 0 ? (
					<p className="text-muted-foreground">The plan check has not started on this pull request yet.</p>
				) : (
					<ul className="space-y-1.5" aria-label="Plan by environment">
						{lines.map((line) => {
							const row = planLineView(line);
							return (
								<li key={line.environment} className="flex items-start gap-2">
									<span className="w-28 shrink-0 truncate font-mono text-ui-xs">{row.environment}</span>
									<span className="flex shrink-0 items-center gap-1.5">
										<StatusBadge status={row.status} tier={row.tier} showLabel={false} aria-hidden />
										{row.status}
									</span>
									{row.detail && <span className="min-w-0 text-muted-foreground">{row.detail}</span>}
								</li>
							);
						})}
					</ul>
				)}
				<p className="text-muted-foreground">{planFooter(check, number)}</p>
				<Button variant="outline" size="sm" className="h-7 text-xs" render={<a href={url} target="_blank" rel="noreferrer" />}>
					View on GitHub
				</Button>
			</PopoverContent>
		</Popover>
	);
}
