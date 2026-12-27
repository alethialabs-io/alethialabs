"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import Link from "next/link";
import { useTranslations } from "next-intl";
import { formatMonthlyRate, formatRelative } from "@repo/format";
import { Notice } from "@repo/ui/notice";
import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { useState, type ReactNode } from "react";
import { RegionError } from "@repo/ui/region-error";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { JobFailureSummary } from "@/components/jobs/job-failure-summary";
import { PlanUnpriced } from "@/components/jobs/plan-unpriced";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import type { PlanResource } from "@/lib/plan/parse-plan";
import { footprintOfStatus, type RegionMove, reviewRegionMove } from "@/lib/projects/region-move";
import type { PlanDeployed } from "@/lib/canvas/component-status";
import { useEnvironmentStatus } from "@/lib/canvas/environment-status-context";
import { clusterHref, evidenceReceiptHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { planCountsSentence } from "./changeset-status";
import { JobLink } from "./job-link";
import type { ReviewController } from "./use-review";

/** How many resources are listed before the rest are folded behind "Show all". */
const RESOURCES_SHOWN = 8;

/** A planned action's mark and word. */
const ACTION: Record<
	PlanResource["action"],
	{ glyph: string; word: "destroy" | "replace" | "change" | "add" | "keep"; rank: number }
> = {
	delete: { glyph: "−", word: "destroy", rank: 0 },
	replace: { glyph: "±", word: "replace", rank: 1 },
	update: { glyph: "~", word: "change", rank: 2 },
	create: { glyph: "+", word: "add", rank: 3 },
	"no-op": { glyph: "·", word: "keep", rank: 4 },
};

/** The plan's resources, the ones a deploy cannot give back first. */
function byConsequence(resources: readonly PlanResource[]): PlanResource[] {
	return [...resources].sort((a, b) => ACTION[a.action].rank - ACTION[b.action].rank);
}

/**
 * Step two of the review: the plan. It says where the environment's latest plan stands — none,
 * queued, running, failed, or finished with its counts, its resources and its cost — and holds the
 * one button that makes a new one. Run plan saves the design first; the button's caption says so.
 */
export function ReviewPlanStep({ review }: { review: ReviewController }) {
	const t = useTranslations("design.reviewPlan");
	const { phase, server } = review;
	const pendingCount = review.changes.length;
	const hasPlan = phase !== "none" && phase !== "loading" && phase !== "unknown";
	// The primary button of the view is whichever step the person is on: Run plan until there is a
	// current plan, Deploy after.
	// A plan that has just been deployed leaves nothing to do next, so neither button is primary.
	const planIsNext = (phase !== "current" && phase !== "deployed") || pendingCount > 0;
	// A region change still in the draft is warned about before Run plan saves it; a saved one is
	// the server's answer (`regionMove`), whichever surface saved it.
	const env = useEnvironmentStatus();
	const draftMove = review.fieldChanges.find((c) => c.kind === "project" && c.field === "region") ?? null;
	const regionMove = reviewRegionMove({
		saved: server?.regionMove,
		draft: draftMove ? { from: draftMove.before, to: draftMove.after } : null,
		footprint: footprintOfStatus(env),
	});

	return (
		<div className="space-y-3">
			<PlanStatus review={review} />

			{regionMove && (
				<RegionMoveAlert
					move={regionMove}
					recreated={
						!draftMove && phase === "current" && server?.summary
							? server.summary.replace + server.summary.delete
							: null
					}
				/>
			)}

			{review.planRefusal && (
				<Notice tone="problem" raised>
					{t("notQueued", { reason: review.planRefusal })}
				</Notice>
			)}
			{review.draftMoved && (
				<Alert>
					<AlertDescription>
						{t("draftMoved")}
					</AlertDescription>
				</Alert>
			)}

			{phase !== "loading" && phase !== "unknown" && (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<DisabledReason reason={review.planBlocked?.reason}>
						<Button
							type="button"
							size="sm"
							variant={planIsNext ? "default" : "outline"}
							aria-busy={review.planPending}
							disabled={review.planPending}
							onClick={review.runPlan}
						>
							{review.planPending
								? t("saving")
								: hasPlan
									? t("runAgain")
									: t("run")}
						</Button>
					</DisabledReason>
					<p className="min-w-0 flex-1 text-ui-sm text-muted-foreground">
						{review.planBlocked
							? review.planBlocked.reason
							: pendingCount > 0
								? t("savesThenPlans", { count: pendingCount })
								: t("plansSaved")}
					</p>
				</div>
			)}
			{server?.planJobId && (phase === "waiting" || phase === "running") && (
				<JobLink jobId={server.planJobId} variant="link">
					{t("viewLog")}
				</JobLink>
			)}
		</div>
	);
}

/**
 * The environment is moving regions (lib/projects/region-move.ts): its resources are in `from` and
 * its saved design puts it in `to`, so the plan recreates them, and nothing in them moves with them.
 * Said before Deploy, never discovered after it. `recreated` is what a plan of the saved design
 * replaces or destroys; null while there is no such plan.
 */
function RegionMoveAlert({ move, recreated }: { move: RegionMove; recreated: number | null }) {
	const t = useTranslations("design.reviewPlan.regionMove");
	return (
		// A condition of the saved design, said before Deploy: it holds until the region is moved back.
		<div data-testid="region-move-alert">
			<Notice tone="condition">
				<p className="font-medium">{t("title", { from: move.from, to: move.to })}</p>
				<p className="text-text-secondary">
					{recreated === null
						? t("uncounted", { from: move.from, to: move.to })
						: t("counted", { count: recreated, from: move.from, to: move.to })}
				</p>
			</Notice>
		</div>
	);
}

/** Where the latest plan stands, and what it found. */
function PlanStatus({ review }: { review: ReviewController }) {
	const t = useTranslations("design.reviewPlan");
	const { phase, server } = review;
	switch (phase) {
		case "loading":
			return (
				<SkeletonRoot className="space-y-2" aria-label={t("loadingLatest")}>
					<Skeleton className="h-4 w-2/3 rounded-none" />
					<Skeleton className="h-4 w-1/2 rounded-none" />
				</SkeletonRoot>
			);
		case "unknown":
			return (
				<RegionError
					title={t("loadError.title")}
					description={t("loadError.description")}
					onRetry={review.retryRead}
				/>
			);
		case "none":
			return (
				<p className="text-ui-md text-muted-foreground">
					{t("none")}
				</p>
			);
		case "waiting":
			return (
				<PlanLine
					badge={<StatusBadge status="queued" label={t("badge.queued")} />}
					text={t("waiting")}
				/>
			);
		case "running":
			return (
				<PlanLine
					badge={<StatusBadge status="running" tier="live" label={t("badge.running")} />}
					text={t("running")}
				/>
			);
		case "failed":
			return (
				<div className="space-y-1.5">
					<PlanLine
						badge={<StatusBadge status="failed" label={t("badge.failed")} />}
						text={t("failed")}
					/>
					{/* The same summary the plan's job page shows: the runner's hint or the first cause a
					    person can act on, the errors grouped by cause, the raw error one click away. */}
					{review.planFailure && (
						<JobFailureSummary
							logs={review.planFailure.logs}
							errorMessage={review.planFailure.errorMessage}
							executionMetadata={review.planFailure.executionMetadata}
							inset={false}
							logBelow={false}
						/>
					)}
					{server?.planJobId && (
						<JobLink jobId={server.planJobId} variant="link">
							{t("viewLog")}
						</JobLink>
					)}
				</div>
			);
		case "cancelled":
			return (
				<PlanLine
					badge={<StatusBadge status="cancelled" label={t("badge.cancelled")} />}
					text={t("cancelled")}
				/>
			);
		case "current":
		case "design-changed":
		case "run-since":
		case "deployed":
			return <PlanResult review={review} />;
	}
}

/**
 * Where a deployed plan's results are: the deploy job, the cluster it runs on, and the environment's
 * Evidence receipt. The cluster link is left out when the environment has no cluster.
 */
function DeployedLinks({ deployed, environmentId }: { deployed: PlanDeployed; environmentId: string }) {
	const t = useTranslations("design.reviewPlan.deployedLinks");
	const orgSlug = useActiveOrgSlug();
	return (
		<nav aria-label={t("label")} data-testid="plan-deployed-links" className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<JobLink jobId={deployed.jobId} variant="link">
				{t("job")}
			</JobLink>
			{deployed.clusterId && (
				<Button variant="link" size="sm" nativeButton={false} render={<Link href={clusterHref(orgSlug, deployed.clusterId)} />}>
					{t("cluster")}
				</Button>
			)}
			<Button variant="link" size="sm" nativeButton={false} render={<Link href={evidenceReceiptHref(orgSlug, environmentId)} />}>
				{t("receipt")}
			</Button>
		</nav>
	);
}

/** One status line: a badge and a sentence. */
function PlanLine({ badge, text }: { badge: ReactNode; text: string }) {
	return (
		<div className="flex items-start gap-2.5">
			<span className="mt-0.5 shrink-0">{badge}</span>
			<p className="min-w-0 flex-1 text-ui-md">{text}</p>
		</div>
	);
}

/** A finished plan: whether it is still the one to deploy, its counts, its resources, its cost. */
function PlanResult({ review }: { review: ReviewController }) {
	const t = useTranslations("design.reviewPlan");
	const tCost = useTranslations("jobs.planCost");
	const { phase, server, resources } = review;
	const [showAll, setShowAll] = useState(false);
	const formatLocale = useFormatLocale();
	if (!server) return null;
	const ran = server.createdAt ? formatRelative(server.createdAt, undefined, formatLocale) : null;
	const deployed = phase === "deployed" ? (server.deployed ?? null) : null;
	const standing = deployed
		? {
				badge: <StatusBadge status="succeeded" label={t("badge.deployed")} />,
				text: deployed.completedAt
					? t("standing.deployedAt", { when: formatRelative(deployed.completedAt, undefined, formatLocale) })
					: t("standing.deployed"),
			}
		: phase === "current"
			? { badge: <StatusBadge status="active" label={t("badge.current")} />, text: t("standing.current") }
			: phase === "design-changed"
				? {
						badge: <StatusBadge status="idle" label={t("badge.outOfDate")} />,
						text: t("standing.designChanged"),
					}
				: {
						badge: <StatusBadge status="idle" label={t("badge.outOfDate")} />,
						text: t("standing.runSince"),
					};
	const ordered = resources.state === "ready" ? byConsequence(resources.resources) : [];
	const visible = showAll ? ordered : ordered.slice(0, RESOURCES_SHOWN);

	return (
		<div className="space-y-3">
			<PlanLine badge={standing.badge} text={ran ? t("standingRan", { standing: standing.text, ran }) : standing.text} />
			{deployed && <DeployedLinks deployed={deployed} environmentId={server.environmentId} />}

			<p className="text-ui-md" data-testid="plan-counts">
				{server.summary
					? planCountsSentence(server.summary)
					: t("noSummary")}
			</p>

			{resources.state === "loading" && (
				<SkeletonRoot className="space-y-1.5" aria-label={t("loadingResources")}>
					<Skeleton className="h-6 w-full rounded-none" />
					<Skeleton className="h-6 w-full rounded-none" />
					<Skeleton className="h-6 w-full rounded-none" />
				</SkeletonRoot>
			)}
			{resources.state === "error" && (
				<p className="text-ui-sm text-muted-foreground">
					{t("resourcesError")}
				</p>
			)}
			{resources.state === "ready" && ordered.length === 0 && (
				<p className="text-ui-sm text-muted-foreground">
					{t("noChanges")}
				</p>
			)}
			{visible.length > 0 && (
				<ul className="space-y-1" aria-label={t("resourcesLabel")}>
					{visible.map((resource) => (
						<li
							key={resource.address}
							className="flex items-center gap-2 border border-border bg-surface-sunken px-2.5 py-1.5"
						>
							<span
								aria-hidden
								className="flex size-4 shrink-0 items-center justify-center border border-border font-mono text-ui-xs leading-none text-muted-foreground"
							>
								{ACTION[resource.action].glyph}
							</span>
							<span className="w-14 shrink-0 font-mono text-ui-2xs uppercase tracking-wide text-muted-foreground">
								{t(`action.${ACTION[resource.action].word}`)}
							</span>
							<span className="shrink-0 text-ui-sm">{resource.displayName}</span>
							<span className="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted-foreground" title={resource.address}>
								{resource.address}
							</span>
						</li>
					))}
				</ul>
			)}
			{ordered.length > RESOURCES_SHOWN && (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					aria-expanded={showAll}
					onClick={() => setShowAll((all) => !all)}
				>
					{showAll ? t("showFewer") : t("showAll", { count: ordered.length })}
				</Button>
			)}

			{/* The estimate style the plan's job page uses: one plan's cost reads one way everywhere. */}
			<p className="text-ui-md">
				<span className="text-muted-foreground">{tCost("label")} </span>
				{server.cost && server.cost.totalMonthly !== null ? (
					formatMonthlyRate(server.cost.totalMonthly, "estimate", server.cost.currency)
				) : (
					<PlanUnpriced reason={server.costUnpricedReason} selfHostedRunner={server.runnerOperator === "self"} />
				)}
			</p>
		</div>
	);
}
