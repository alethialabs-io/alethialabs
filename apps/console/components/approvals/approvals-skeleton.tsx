"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals routes' loading forms, box for box against what each page draws (RUBRIC B2). Every
// line of copy is a line box at the copy's own rung (`SkeletonLine`), and every bordered box the page
// draws — the pane, the digest, the note, a fact row, the readiness box — is the same bordered box
// here with the same padding, so a block lands where the page's block will.
//
// What the audit measured before this (dev run 52205508524): the inbox's pane drew a framed summary
// in the "what will change" column, where the page draws a heading, a line and three fact rows (0.078
// against the 0.02 budget); the full review's readiness box was 232px tall over a 434px one (0.032);
// and the access change review painted the plan review's tabs-and-side-panel frame over a page that is
// one bordered card (0.113).

import { cn } from "@repo/ui/utils";
import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";
import { Skeleton } from "@repo/ui/skeleton";
import type { ReactNode } from "react";
import { SkeletonLine } from "@/components/skeleton/skeleton-line";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import { APPROVAL_PANE_MEASURE, APPROVAL_REVIEW_MEASURE, APPROVALS_LIST, APPROVALS_SPLIT, DECISION_GRID, DIGEST_IN_BOX, PANE_BODY, PANE_FOOT, PANE_HEAD, REVIEW_GRID } from "./layout";
import { useReviewOpening } from "./review-opening";

/**
 * `ApprovalDigest`: the label row, the eight characters at their display size, and the caption, which
 * wraps to two lines in the 220px column the pane gives it and the side panel's 20rem.
 */
function DigestSkeleton({ className }: { className?: string }) {
	return (
		<div className={cn("rounded-md border bg-surface p-4", className)} data-part="digest">
			<SkeletonLine className="text-ui-sm" bar="w-14" />
			<SkeletonLine className="mt-2 font-mono text-display-xs" bar="w-40" />
			<div className="mt-2">
				<SkeletonLine className="text-ui-sm" />
				<SkeletonLine className="text-ui-sm" bar="w-2/3" />
			</div>
		</div>
	);
}

/** `ApprovalNote`: the dashed box, its "who wrote it · unverified" caption and `lines` lines of note. */
function NoteSkeleton({ lines }: { lines: number }) {
	return (
		<div className="rounded-md border border-dashed p-4" data-part="note">
			<SkeletonLine className="font-mono text-ui-2xs" bar="w-28" />
			<div className="mt-2">
				{Array.from({ length: lines }, (_, i) => (
					<SkeletonLine key={i} className="text-ui-md" bar={i === lines - 1 ? "w-1/2" : undefined} />
				))}
			</div>
		</div>
	);
}

/** One `Fact` row (approval-sections.tsx): the term beside a value `lines` lines tall. */
function FactSkeleton({ lines }: { lines: number }) {
	return (
		<div className="grid grid-cols-1 gap-1 py-2 sm:grid-cols-[9rem_1fr] sm:gap-4">
			<SkeletonLine className="text-ui-sm" bar="w-20" />
			<div>
				{Array.from({ length: lines }, (_, i) => (
					<SkeletonLine key={i} className="text-ui-md" bar={i === lines - 1 ? "w-2/3" : undefined} />
				))}
			</div>
		</div>
	);
}

/** A pane header (the 17px title and the "requested … by … through …" byline under it). */
function PaneHeaderSkeleton({ bylineLines }: { bylineLines: number }) {
	return (
		<div className={PANE_HEAD}>
			<div className="min-w-0 flex-1">
				<SkeletonLine className="text-ui-xl font-semibold" bar="w-1/2" />
				<div className="mt-1.5">
					{Array.from({ length: bylineLines }, (_, i) => (
						<SkeletonLine key={i} className="text-ui-md" bar={i === bylineLines - 1 ? "w-1/2" : "w-full"} />
					))}
				</div>
			</div>
		</div>
	);
}

/** A decision footer: the sentence above the time left, Deny and Approve. */
function DecisionFooterSkeleton({ lines }: { lines: number }) {
	return (
		<div className={PANE_FOOT}>
			<div className="space-y-3">
				<div>
					{Array.from({ length: lines }, (_, i) => (
						<SkeletonLine key={i} className="text-ui-md" bar={i === lines - 1 ? "w-1/2" : undefined} />
					))}
				</div>
				<div className="flex items-center gap-2">
					<SkeletonLine className="mr-auto text-ui-sm" bar="w-16" />
					<Skeleton className="h-10 w-24" />
					<Skeleton className="h-10 w-40" />
				</div>
			</div>
		</div>
	);
}

/**
 * The loading form of the approvals inbox, in the boxes it renders: the one-row `ListToolbar` (a search
 * and the three facets: Operation, Environment, Requested through; no count), then the rail (its tabs
 * and rows) beside the open request in the pane's own shape. Synchronous: it reads nothing.
 *
 * The pane is a deploy request that waits, as approval-pane.tsx draws one: the header (title and a
 * one-line byline), then "what will change" — its 12px label, the counts strip and the cost,
 * verification and plan rows — beside the 220px digest-and-note column from 1400px, then the decision. The band a production or destroy request
 * carries is not drawn: which request opens is not known here.
 */
export function ApprovalsSkeleton() {
	return (
		<SkeletonRoot className="space-y-4" data-skeleton="approvals" inert>
			<ListToolbarSkeleton facets={3} />
			<div className={APPROVALS_SPLIT}>
				<div className={cn(APPROVALS_LIST, "space-y-px overflow-hidden rounded-md border")}>
					<div className="border-b p-2">
						<Skeleton className="h-[34px] w-full" />
					</div>
					{/* A waiting row as the rail draws it: the title, the reason, who asked and the time left. */}
					{Array.from({ length: 6 }, (_, i) => (
						<div key={i} className="py-[11px] pr-3 pl-3.5">
							<SkeletonLine className="text-ui-md" bar="w-3/4" />
							<div className="mt-[5px] pl-6">
								<SkeletonLine className="text-ui-sm" bar="w-2/3" />
							</div>
							<div className="mt-1 pl-6">
								<SkeletonLine className="text-ui-sm" bar="w-1/2" />
							</div>
						</div>
					))}
				</div>
				<div className={cn(APPROVAL_PANE_MEASURE, "hidden overflow-hidden rounded-md border bg-background md:block")}>
					<PaneHeaderSkeleton bylineLines={1} />
					<div className={cn("grid gap-6", PANE_BODY, DECISION_GRID)}>
						<div className="min-w-0 space-y-3">
							<SkeletonLine className="text-ui-sm" bar="w-28" />
							{/* The counts strip: one line of 13px mono inside its 6px padding. */}
							<div className="py-1.5">
								<SkeletonLine className="font-mono text-ui-md" bar="w-2/3" />
							</div>
							<div className="divide-y divide-border">
								<FactSkeleton lines={1} />
								<FactSkeleton lines={1} />
								<FactSkeleton lines={1} />
							</div>
						</div>
						<div className="space-y-4">
							<DigestSkeleton />
							<NoteSkeleton lines={3} />
						</div>
					</div>
					<DecisionFooterSkeleton lines={3} />
				</div>
			</div>
		</SkeletonRoot>
	);
}

/** One event of the Conversation tab's story (`Timeline`): the round mark, the sentence, its detail. */
function EventSkeleton({ last = false, children }: { last?: boolean; children: ReactNode }) {
	return (
		<div className={cn("flex gap-3.5", !last && "pb-5")}>
			<Skeleton className="size-8 shrink-0 rounded-full" />
			<div className="min-w-0 flex-1">
				{/* The padding sits OUTSIDE the line box: `h-[1lh]` is a border-box height. */}
				<div className="pt-1.5">
					<SkeletonLine className="text-ui-md leading-normal" bar="w-3/4" />
				</div>
				<div className="mt-2.5">{children}</div>
			</div>
		</div>
	);
}

/**
 * The loading form of a request's full review (approval-review.tsx), drawn from how THIS request opens
 * (`useReviewOpening`, read by the route's layout; without it, a waiting request with a note and no
 * band): the band, the byline row with its two buttons, then the tabs over the Conversation story — the
 * request with its note box (or the "no note" line), then the plan — beside the readiness box (its
 * rows, the digest, the time left over Deny and Approve side by side) or, once decided, the digest alone. Reads nothing itself.
 */
export function ApprovalReviewSkeleton() {
	const { band, note, pending } = useReviewOpening() ?? { band: false, note: true, pending: true };
	return (
		<SkeletonRoot className={cn("space-y-4", APPROVAL_REVIEW_MEASURE)} data-skeleton="approval-review" inert>
			{band ? <Skeleton className="h-[calc(1lh+14px)] w-full font-mono text-ui-xs" data-part="band" /> : null}
			{/* The meta row: the standing pill, the byline, Copy link and the keys button. */}
			<div className="flex items-center gap-2.5">
				<Skeleton className="h-[26px] w-24 shrink-0 rounded-full" />
				<SkeletonLine className="min-w-0 flex-1 text-ui-md" bar="w-1/2" />
				<div className="ml-auto flex items-center gap-1">
					<Skeleton className="h-8 w-24" />
					<Skeleton className="size-8" />
				</div>
			</div>
			<div className={cn("grid items-start gap-6", REVIEW_GRID)}>
				<div className="flex flex-col gap-2">
					{/* The underline tabs, over a hairline. */}
					<div className="border-b">
						<Skeleton className="h-9 w-64" />
					</div>
					<div className="pt-3">
						<EventSkeleton>{note ? <NoteSkeleton lines={1} /> : <SkeletonLine className="text-ui-sm" bar="w-24" />}</EventSkeleton>
						<EventSkeleton last>
							<SkeletonLine className="text-ui-sm" bar="w-1/2" />
						</EventSkeleton>
					</div>
				</div>
				{pending ? (
					<div className="overflow-hidden rounded-lg border border-border-strong bg-surface" data-part="readiness">
						<div className="px-4 py-3.5">
							<SkeletonLine className="text-ui-lg font-medium" bar="w-2/3" />
						</div>
						{/* Verification and the rules: a mark and a sentence each. */}
						{[0, 1].map((i) => (
							<div key={i} className="flex items-start gap-2.5 border-t px-4 py-[11px]">
								<Skeleton className="mt-px size-[18px] shrink-0 rounded-full" />
								<div className="min-w-0 flex-1">
									<SkeletonLine className="text-ui-md leading-[1.45]" />
									<SkeletonLine className="text-ui-md leading-[1.45]" bar="w-1/2" />
								</div>
							</div>
						))}
						<DigestSkeleton className={DIGEST_IN_BOX} />
						<div className="space-y-3 border-t bg-background px-4 py-3.5">
							<div>
								<SkeletonLine className="text-ui-md" />
								<SkeletonLine className="text-ui-md" />
								<SkeletonLine className="text-ui-md" bar="w-1/2" />
							</div>
							<div className="flex flex-wrap items-center gap-2">
								<div className="basis-full">
									<SkeletonLine className="text-ui-sm" bar="w-16" />
								</div>
								<Skeleton className="h-10 w-24" />
								<Skeleton className="h-10 flex-1" />
							</div>
						</div>
					</div>
				) : (
					<DigestSkeleton />
				)}
			</div>
		</SkeletonRoot>
	);
}

/**
 * The loading form of an access change's full review (access-change-review.tsx): the keys button's
 * row, then ONE bordered card as `AccessChangePane` draws a waiting change — the header, the change
 * (its heading, the summary and a fact row) beside the digest and the note, and the decision footer.
 * Synchronous: it reads nothing.
 */
export function AccessChangeReviewSkeleton() {
	return (
		<SkeletonRoot className={cn("space-y-4", APPROVAL_REVIEW_MEASURE)} data-skeleton="access-change-review" inert>
			<div className="flex justify-end">
				<Skeleton className="size-8" />
			</div>
			<div className="overflow-hidden rounded-md border bg-background">
				<PaneHeaderSkeleton bylineLines={1} />
				<div className={cn("grid gap-6", PANE_BODY, DECISION_GRID)}>
					<div className="min-w-0">
						<div className="flex flex-col gap-1">
							<SkeletonLine className="text-ui-sm" bar="w-24" />
							<SkeletonLine className="text-ui-md" bar="w-2/3" />
						</div>
						<div className="mt-2">
							<FactSkeleton lines={1} />
						</div>
					</div>
					<div className="space-y-4">
						<DigestSkeleton />
						<NoteSkeleton lines={3} />
					</div>
				</div>
				<DecisionFooterSkeleton lines={1} />
			</div>
		</SkeletonRoot>
	);
}
