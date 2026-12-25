"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { cn } from "@repo/ui/utils";
import { CheckCircle2, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { useTranslations } from "next-intl";
import { PlanUnpriced } from "@/components/jobs/plan-unpriced";
import { clusterHref, envHref, evidenceReceiptHref } from "@/lib/routing";
import type { DriftDetail, DriftPosture } from "@/types/jsonb.types";
import { DRIFT_PREVIEW_COUNT, type JobResult, readDeployWarnings, readJobResult } from "./job-result";

/** The kind pill's word for each way a resource diverged (the Go `drift.Kind`). */

/** The frame every result shares: bordered, under the status line, headed by its finding. */
function ResultFrame({
	finding,
	label,
	children,
}: {
	/** The block's first line — what the job FOUND, which the status pill does not say. */
	finding: string;
	/** What kind of result this is, for assistive tech (the heading is the finding, not the kind). */
	label: string;
	children?: ReactNode;
}) {
	return (
		<section aria-label={label} data-slot="job-outcome" className="mt-3 rounded-md border border-border px-3 py-2.5">
			<SectionHeading level={2} title={finding} />
			{children}
		</section>
	);
}

/** One drifted resource: a grayscale kind pill, its address, and the attribute paths that differed. */
function DriftRow({ detail }: { detail: DriftDetail }) {
	const t = useTranslations("jobs.outcome.kind");
	return (
		<li className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1">
			<span className="w-16 shrink-0 rounded-sm border border-border px-1.5 text-center font-mono text-ui-3xs uppercase text-text-secondary">
				{t(detail.kind)}
			</span>
			<span className="min-w-0 break-all font-mono text-ui-sm text-text-primary">{detail.address}</span>
			{/* Paths, never values (`DriftDetail.attributes`). Empty means "not computed". */}
			{detail.attributes && detail.attributes.length > 0 && (
				<span className="min-w-0 break-all text-ui-xs text-text-tertiary">{detail.attributes.join(", ")}</span>
			)}
		</li>
	);
}

/**
 * A drift job's result: the drifted count as the finding, what was dismissed and what was not
 * checked, then the first {@link DRIFT_PREVIEW_COUNT} resources with a disclosure for the rest.
 */
function DriftResult({ posture }: { posture: DriftPosture }) {
	const t = useTranslations("jobs.outcome");
	const [showAll, setShowAll] = useState(false);
	const details = posture.details ?? [];
	const shown = showAll ? details : details.slice(0, DRIFT_PREVIEW_COUNT);
	const hidden = details.length - DRIFT_PREVIEW_COUNT;
	const finding = posture.in_sync
		? t("inSync")
		: t("drifted", { count: posture.drifted });
	const normalized = posture.normalized ?? 0;

	return (
		<ResultFrame finding={finding} label={t("driftLabel")}>
			<div className="mt-1 space-y-0.5 text-ui-sm text-text-tertiary">
				{normalized > 0 && <p>{t("normalized", { count: normalized })}</p>}
				{/* So the count is never read as "everything": a refresh-only scan cannot see what is
				    in the cloud but not in state. */}
				{posture.unmanaged_known ? (
					posture.unmanaged > 0 && <p>{t("unmanaged", { count: posture.unmanaged })}</p>
				) : (
					<p>{t("unmanagedUnchecked")}</p>
				)}
			</div>
			{details.length > 0 && (
				<ul
					aria-label={t("driftedList")}
					className={cn(
						"mt-2 divide-y divide-border/40 border-t border-border/40",
						// Expanded, the list scrolls inside the header rather than pushing the log off screen.
						showAll && "max-h-48 overflow-y-auto",
					)}
				>
					{shown.map((d, i) => (
						<DriftRow key={`${d.address}-${i}`} detail={d} />
					))}
				</ul>
			)}
			{hidden > 0 && (
				<div className="mt-1 flex items-center gap-2 text-ui-sm text-text-tertiary">
					{!showAll && <span>{t("more", { count: hidden })}</span>}
					<Button
						variant="link"
						size="sm"
						className="h-auto px-0"
						aria-expanded={showAll}
						onClick={() => setShowAll((v) => !v)}
					>
						{showAll ? t("showFewer") : t("showAll", { count: details.length })}
					</Button>
				</div>
			)}
		</ResultFrame>
	);
}

/**
 * A plan job's result: the change total as the finding, the per-action counts, and the cost line —
 * or, for an unpriced plan, the board's sentence saying why it has none.
 */
function PlanResult({
	result,
	selfHostedRunner,
}: {
	result: Extract<NonNullable<JobResult>, { kind: "plan" }>;
	selfHostedRunner: boolean;
}) {
	const t = useTranslations("jobs.outcome");
	const tCost = useTranslations("jobs.planCost");
	const { counts, cost } = result;
	const total = counts.create + counts.update + counts.delete + counts.replace;
	const finding =
		total === 0
			? t("noChanges")
			: t("planned", { count: total });

	return (
		<ResultFrame finding={finding} label={t("planLabel")}>
			<p className="mt-1 font-mono text-ui-sm text-text-secondary">
				{t("planCounts", {
					create: counts.create,
					update: counts.update,
					destroy: counts.delete,
					replace: counts.replace,
				})}
			</p>
			{cost && (
				<p className="mt-0.5 text-ui-sm text-text-tertiary">
					{cost.delta !== null && (
						<>
							{t.rich("costDelta", {
								value: () => <span className="font-mono text-text-secondary">{cost.delta}</span>,
							})}
						</>
					)}
					{cost.delta !== null && cost.total !== null && " · "}
					{cost.total !== null && (
						<>
							{t.rich("costTotal", {
								value: () => <span className="font-mono text-text-secondary">{cost.total}</span>,
							})}
						</>
					)}
				</p>
			)}
			{!cost && (
				<p data-testid="plan-unpriced" className="mt-0.5 text-ui-sm text-text-tertiary">
					{tCost("label")} <PlanUnpriced reason={result.unpriced} selfHostedRunner={selfHostedRunner} />
				</p>
			)}
		</ResultFrame>
	);
}

/** Where a job's results live: its organization, project, environment and the environment's cluster. */
export interface JobOutcomeTarget {
	org: string;
	projectSlug: string | null;
	environmentId: string | null;
	clusterId: string | null;
}

/**
 * A successful deploy's result: it applied its plan, and the links to what it produced — the cluster,
 * the environment's Evidence receipt and the project's board. A link whose target is unknown (no
 * cluster, a job with no environment) is left out rather than pointed somewhere general.
 */
function DeployResult({ target }: { target: JobOutcomeTarget | null }) {
	const t = useTranslations("jobs.outcome.deploy");
	const links: { key: string; href: string; label: string }[] = [];
	if (target?.clusterId) links.push({ key: "cluster", href: clusterHref(target.org, target.clusterId), label: t("cluster") });
	if (target?.environmentId) {
		links.push({ key: "receipt", href: evidenceReceiptHref(target.org, target.environmentId), label: t("receipt") });
		if (target.projectSlug) {
			links.push({ key: "canvas", href: envHref(target.org, target.projectSlug, target.environmentId), label: t("canvas") });
		}
	}
	return (
		<ResultFrame finding={t("finding")} label={t("label")}>
			<p className="mt-1 text-ui-sm text-text-tertiary">{t("applied")}</p>
			{links.length > 0 && (
				<nav aria-label={t("linksLabel")} data-testid="job-deploy-links" className="mt-1.5 flex flex-wrap items-center gap-x-3">
					{links.map((link) => (
						<Button
							key={link.key}
							variant="link"
							size="sm"
							className="h-auto px-0"
							nativeButton={false}
							render={<Link href={link.href} />}
						>
							{link.label}
						</Button>
					))}
				</nav>
			)}
		</ResultFrame>
	);
}

/** How many deploy warnings the block lists before the "Show all" disclosure. */
const WARNING_PREVIEW_COUNT = 3;

/**
 * What a DEPLOY went on without, under its status line: the runner's manifest warnings, first
 * {@link WARNING_PREVIEW_COUNT} then a disclosure for the rest. Renders nothing for a job with none.
 *
 * It is shown for a deploy in any status. On a successful one it is the difference between "the
 * job ran" and "everything asked for is deployed"; on a failed one it is often the cause. Each
 * warning is the runner's own sentence, rendered as text.
 */
export function DeployWarnings({ job }: { job: { job_type: string; execution_metadata: unknown } }) {
	const t = useTranslations("jobs.outcome");
	const [showAll, setShowAll] = useState(false);
	const warnings = readDeployWarnings(job);
	if (warnings.length === 0) return null;
	const shown = showAll ? warnings : warnings.slice(0, WARNING_PREVIEW_COUNT);
	const hidden = warnings.length - WARNING_PREVIEW_COUNT;

	return (
		<section
			aria-label={t("warningsLabel")}
			data-slot="job-deploy-warnings"
			className="mt-3 rounded-md border border-border px-3 py-2.5"
		>
			<SectionHeading
				level={2}
				title={
					<span className="flex items-center gap-2">
						<TriangleAlert className="size-4 shrink-0 text-text-secondary" aria-hidden />
						{t("warnings", { count: warnings.length })}
					</span>
				}
			/>
			<p className="mt-1 text-ui-sm text-text-tertiary">
				{t("warningsIntro")}
			</p>
			<ul
				aria-label={t("warningsList")}
				className={cn(
					"mt-2 divide-y divide-border/40 border-t border-border/40",
					// Expanded, the list scrolls inside the header rather than pushing the log off screen.
					showAll && "max-h-48 overflow-y-auto",
				)}
			>
				{shown.map((warning, i) => (
					<li key={`${i}-${warning}`} className="break-words py-1 text-ui-sm text-text-primary">
						{warning}
					</li>
				))}
			</ul>
			{hidden > 0 && (
				<div className="mt-1 flex items-center gap-2 text-ui-sm text-text-tertiary">
					{!showAll && <span>{t("more", { count: hidden })}</span>}
					<Button
						variant="link"
						size="sm"
						className="h-auto px-0"
						aria-expanded={showAll}
						onClick={() => setShowAll((v) => !v)}
					>
						{showAll ? t("showFewer") : t("showAll", { count: warnings.length })}
					</Button>
				</div>
			)}
		</section>
	);
}

/**
 * The outcome of a SUCCESSFUL job, under its status line (#6134). `SUCCESS` means the job ran; for
 * a drift scan or a plan, this block says what it FOUND, and for a deploy where its result is, from the result the runner stored on the
 * row. A job with no structured result keeps the plain sentence it always had.
 */
export function JobOutcome({
	job,
	target = null,
	selfHostedRunner = false,
}: {
	job: { job_type: string; status: string; execution_metadata: unknown };
	/** Where the job's results live, for a deploy's links; null shows a deploy's result without them. */
	target?: JobOutcomeTarget | null;
	/** True when the org's own runner ran the job: an unpriced plan then names the pricing key. */
	selfHostedRunner?: boolean;
}) {
	const t = useTranslations("jobs");
	const result = readJobResult(job);

	if (result === null) {
		return (
			<p className="mt-3 flex items-center gap-2 text-ui-md text-text-secondary">
				<CheckCircle2 className="size-4 shrink-0" />
				{t("detail.completed")}
			</p>
		);
	}

	if (result.kind === "unreadable") {
		const subject = result.subject === "drift" ? "drift" : "plan";
		return (
			<ResultFrame finding={t(`outcome.unreadableTitle.${subject}`)} label={t(`outcome.unreadableLabel.${subject}`)}>
				<p className="mt-1 text-ui-sm text-text-tertiary">
					{t("outcome.unreadable")}
				</p>
			</ResultFrame>
		);
	}

	if (result.kind === "deploy") return <DeployResult target={target} />;
	return result.kind === "drift" ? (
		<DriftResult posture={result.posture} />
	) : (
		<PlanResult result={result} selfHostedRunner={selfHostedRunner} />
	);
}
