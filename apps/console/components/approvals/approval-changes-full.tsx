"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FULL REVIEW'S CHANGES TAB (approvals final design 2026-12-26 §3): every resource the plan
// changes, grouped with what cannot be undone first (Destroyed → Replaced → Created → Updated), each
// row opening onto its attribute diff. A group folds after GROUP_FOLD rows; "Expand all" opens every
// row's diff at once. Read from the plan job (`jobs.planResult`), never from the request, so what is
// shown is what would run. A project delete and a release have no plan: they show their paragraph.

import { Button } from "@repo/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/ui/collapsible";
import { EmptyState } from "@repo/ui/empty";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, FileQuestion } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { type AttributeChange, groupDiffs, planDiff, type ResourceDiff } from "@/lib/plan/plan-diff";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { ACTION_SIGN, ApprovalChanges, CountChips } from "./approval-sections";

/** Rows a group shows before it folds the rest behind "Show n more". */
const GROUP_FOLD = 10;

/** The Changes tab of the full review. */
export function ApprovalChangesFull({ approval, orgSlug }: { approval: ApprovalDetail; orgSlug: string }) {
	// No plan to list: the same paragraph the pane shows.
	if (approval.operation === "delete_project" || approval.operation === "release" || approval.plan_job_id === null) {
		return <ApprovalChanges approval={approval} orgSlug={orgSlug} />;
	}
	return <PlanDiffs approval={approval} planJobId={approval.plan_job_id} orgSlug={orgSlug} />;
}

/** Every change of plan job `planJobId`, grouped. */
function PlanDiffs({ approval, planJobId, orgSlug }: { approval: ApprovalDetail; planJobId: string; orgSlug: string }) {
	const t = useTranslations("approvals.review");
	const plan = useQuery({ ...orpc.jobs.planResult.queryOptions({ input: { id: planJobId } }), retry: retryUnlessRefused });
	const [expanded, setExpanded] = useState(false);
	// Bumped by "Expand all" / "Collapse all", so every row takes the new state once and then is its own.
	const [generation, setGeneration] = useState(0);
	const planHref = `/${orgSlug}/~/jobs/${planJobId}`;

	if (plan.isPending) {
		return (
			<div className="space-y-3" data-state="loading" aria-busy>
				<Skeleton className="h-8 w-64" />
				<Skeleton className="h-40 w-full" />
			</div>
		);
	}
	const diffs = plan.data?.execution_metadata?.plan_result ? planDiff(plan.data.execution_metadata.plan_result) : [];
	if (diffs.length === 0) {
		return (
			<EmptyState
				icon={<FileQuestion />}
				level={3}
				title={plan.isError ? t("changesFailedTitle") : t("noChangesTitle")}
				description={plan.isError ? t("changesFailedBody") : undefined}
				action={
					<Button variant="outline" size="sm" nativeButton={false} render={<Link href={planHref} />}>
						{t("openPlanJob")}
					</Button>
				}
			/>
		);
	}
	const groups = groupDiffs(diffs);
	const withAttributes = diffs.some((d) => d.attributes.length > 0);
	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				{approval.plan_counts ? <CountChips counts={approval.plan_counts} /> : <span />}
				<div className="flex items-center gap-2">
					{withAttributes ? (
						<Button
							variant="outline"
							size="sm"
							aria-pressed={expanded}
							onClick={() => {
								setExpanded(!expanded);
								setGeneration(generation + 1);
							}}
						>
							{expanded ? t("collapseAll") : t("expandAll")}
						</Button>
					) : null}
					<Button variant="ghost" size="sm" nativeButton={false} render={<Link href={planHref} />}>
						{t("openPlanJob")}
					</Button>
				</div>
			</div>
			{groups.map((g) => (
				<DiffGroup key={g.action} action={g.action} items={g.items} expanded={expanded} generation={generation} />
			))}
		</div>
	);
}

/** One action's group: its heading, the first rows, the rest folded. */
function DiffGroup({
	action,
	items,
	expanded,
	generation,
}: {
	action: ResourceDiff["action"];
	items: ResourceDiff[];
	expanded: boolean;
	generation: number;
}) {
	const t = useTranslations("approvals.review");
	const [unfolded, setUnfolded] = useState(false);
	const shown = unfolded || expanded ? items : items.slice(0, GROUP_FOLD);
	const hidden = items.length - shown.length;
	return (
		<section aria-label={t(`group.${action}`, { count: items.length })} data-group={action} className="space-y-2">
			<SectionHeading level={3} title={t(`group.${action}`, { count: items.length })} />
			<ul className="divide-y divide-border rounded-md border">
				{shown.map((d) => (
					<DiffRow key={`${d.address}:${generation}`} diff={d} defaultOpen={expanded} />
				))}
			</ul>
			{hidden > 0 ? (
				<Button variant="ghost" size="sm" onClick={() => setUnfolded(true)}>
					{t("showMore", { count: hidden })}
				</Button>
			) : null}
		</section>
	);
}

/** One resource: its address and action; its attribute diff behind a disclosure. */
function DiffRow({ diff, defaultOpen }: { diff: ResourceDiff; defaultOpen: boolean }) {
	const t = useTranslations("approvals.plan");
	const head = (
		<span className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
			<span className="min-w-0 break-all font-mono text-ui-sm text-text-primary">
				<span aria-hidden className="mr-2 text-text-secondary">
					{ACTION_SIGN[diff.action]}
				</span>
				{diff.address}
			</span>
			<span className="shrink-0 text-ui-sm text-text-secondary">{t(`action.${diff.action}`)}</span>
		</span>
	);
	if (diff.attributes.length === 0) {
		return <li className="flex items-baseline gap-2 px-3 py-2 pl-9">{head}</li>;
	}
	return (
		<li>
			<Collapsible defaultOpen={defaultOpen}>
				<CollapsibleTrigger className="group flex w-full items-baseline gap-2 px-3 py-2 text-left hover:bg-surface-sunken">
					<ChevronRight aria-hidden className="size-4 shrink-0 self-center text-text-secondary transition-transform group-data-[panel-open]:rotate-90" />
					{head}
				</CollapsibleTrigger>
				<CollapsibleContent>
					<AttributeList attributes={diff.attributes} />
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}

/** An attribute diff: name, before → after; sensitive and known-after-apply values said, never shown. */
function AttributeList({ attributes }: { attributes: AttributeChange[] }) {
	const t = useTranslations("approvals.review");
	/** One side of a change, as text. */
	const side = (a: AttributeChange, value: string | null, after: boolean) => {
		if (a.sensitive) return <span className="italic text-text-secondary">{t("sensitive")}</span>;
		if (after && a.unknownAfter) return <span className="italic text-text-secondary">{t("knownAfterApply")}</span>;
		if (value === null) return <span className="text-text-tertiary">{t("none")}</span>;
		return <span className="break-all">{value}</span>;
	};
	return (
		<dl className="space-y-1 border-t bg-surface-sunken px-9 py-2 font-mono text-ui-xs">
			{attributes.map((a) => (
				<div key={a.key} className="flex flex-wrap gap-x-2">
					<dt className="text-text-secondary">{a.key}</dt>
					<dd className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-text-primary">
						{side(a, a.before, false)}
						<span aria-hidden className="text-text-tertiary">
							→
						</span>
						<span className="sr-only">{t("becomes")}</span>
						{side(a, a.after, true)}
					</dd>
				</div>
			))}
		</dl>
	);
}
