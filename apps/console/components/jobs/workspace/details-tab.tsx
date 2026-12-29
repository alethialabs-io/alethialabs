"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DETAILS TAB (Jobs design §3.4). Everything about a run that is not its changes, its log or its
// approval, in the order a person debugging it asks: what it found (probes and scans), the run (who,
// through what, on which runner, which cloud, which attempt), time (waited, ran, the phases), versions,
// inputs, related jobs (plan → deploy → drift checks, and re-run lineage), evidence, and the ids.
//
// The phases are the log's own (S6 markers, lib/jobs/log-phases.ts), so the Details tab and the Log
// tab cannot disagree. Related jobs and the typical duration are `jobs.related` (S9, S11).

import { formatDate, formatDuration, formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { Notice } from "@repo/ui/notice";
import { SectionHeading } from "@repo/ui/section-heading";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useUiWords } from "@repo/ui/ui-words";
import { cn } from "@repo/ui/utils";
import { Braces, ExternalLink } from "lucide-react";
import { PROVIDER_LABELS, ProviderIcon } from "@repo/ui/provider-icon";
import { JobRunnerLabel } from "@/app/(private)/[org]/~/jobs/[id]/job-runner";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { JobOutcome } from "@/app/(private)/[org]/~/jobs/[id]/job-outcome";
import { ClockSlot, jobHref } from "@/components/jobs/columns";
import { EngineVersion } from "@/components/jobs/engine-version";
import { jobStatusLabel, jobTypeLabel } from "@/components/jobs/jobs-facets";
import { parseRequestedVia } from "@/lib/git/pr-loop/opened-via";
import { agentAppFor } from "@/lib/agents/catalog";
import type { LogSection } from "@/lib/jobs/log-phases";
import type { JobRelated } from "@/lib/jobs/related";
import { evidenceReceiptHref } from "@/lib/routing";
import type { JobDetail } from "@/lib/rpc/procedures/jobs";
import { hasReceipt } from "./pane-model";
import { StartedByText } from "./job-list";

/** The kinds whose Details tab opens with what they found. */
const FINDING_KINDS: ReadonlySet<string> = new Set(["PROBE_CLUSTER", "IAC_SCAN", "CHART_SCAN", "ANALYZE_REPO"]);

/** A value with a copy button beside it. */
function Copyable({ value, mono = true }: { value: string; mono?: boolean }) {
	return (
		<span className="inline-flex max-w-full items-center gap-1">
			<span className={cn("truncate", mono && "font-mono")}>{value}</span>
			<CopyButton text={value} />
		</span>
	);
}

/**
 * A section's facts as the approved mockup's `.kv3` sets them (fidelity audit JOB-5): the label in a
 * 150px column and the value IMMEDIATELY beside it, in the body's sans — not a bordered box with the
 * value pushed ~650px to the right edge, which made the eye cross the pane for every fact.
 */
function FactList({ children }: { children: ReactNode }) {
	return <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-ui-md sm:grid-cols-[150px_minmax(0,1fr)]">{children}</dl>;
}

/** One fact: its label, its value, and an optional qualifier under the value. */
function Fact({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
	return (
		<>
			<dt className="text-text-secondary">{label}</dt>
			<dd className="min-w-0 text-text-primary">
				{value}
				{sub ? <span className="block text-ui-sm text-text-tertiary">{sub}</span> : null}
			</dd>
		</>
	);
}

/** A cloud's display name ("AWS"), or the slug as written for one the mark set does not know. */
function cloudLabel(provider: string): string {
	return Object.entries(PROVIDER_LABELS).find(([slug]) => slug === provider)?.[1] ?? provider;
}

/** The Details tab's section headings: the mockup's 13px/500, under the pane's own 15px title. */
const DETAILS_HEADING = "[&_[data-slot=section-heading-title]]:text-ui-md";

/** Widest text {@link LocalDateTime} prints, so its slot is that wide before hydration. */
const DATETIME_SIZER = "30 Sep, 12:00";

/** A timestamp in the browser's timezone — read only after hydration, in a width-reserving slot. */
function LocalDateTime({ at }: { at: Date | string | null }) {
	const hydrated = useHydrated();
	if (at === null) return formatDate(null, "datetime");
	return <ClockSlot sizer={DATETIME_SIZER}>{hydrated ? formatRecentDate(at, "datetime") : null}</ClockSlot>;
}

/** Milliseconds between two instants, or null when either is missing. */
function between(from: string | null, to: string | null): number | null {
	if (!from || !to) return null;
	const ms = Date.parse(to) - Date.parse(from);
	return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** The Details tab for `job`. */
export function DetailsTab({
	job,
	org,
	sections,
	related,
	onRetryRelated,
	authorLabel,
	onJson,
}: {
	job: JobDetail;
	org: string;
	/** The log's phases (S6); empty when the runner wrote no markers. */
	sections: readonly LogSection[];
	related: JobRelated | null;
	/** Present only when the related read FAILED: the section then says so, with this retry. */
	onRetryRelated?: () => void;
	authorLabel: (userId: string) => string;
	onJson: (which: "inputs" | "metadata") => void;
}) {
	const tJobs = useTranslations("jobs");
	const t = useTranslations("jobs.pane.details");
	const tPhase = useTranslations("jobs.log.phases");
	const tDetail = useTranslations("jobs.detail");
	const uiWords = useUiWords();
	const meta = job.execution_metadata;
	const receipt = meta?.verify_receipt ?? null;
	const via = parseRequestedVia(job.requested_via);
	const viaText =
		via === null
			? t("viaConsole")
			: via === "cli"
				? t("viaCli")
				: t("viaAgent", { name: agentAppFor(via.slice(4))?.name ?? via.slice(4) });
	/** An instant as ISO text; null for none, or for a value that is not a time. */
	const iso = (v: Date | string | null | undefined): string | null => {
		if (v === null || v === undefined) return null;
		const d = new Date(v);
		return Number.isNaN(d.getTime()) ? null : d.toISOString();
	};
	const waited = between(iso(job.created_at), iso(job.started_at ?? job.claimed_at));
	const ran = between(iso(job.started_at), iso(job.completed_at));
	const timed = sections
		.filter((s) => s.phase !== null && s.startedAt !== null)
		.map((s) => ({ ...s, durationMs: between(s.startedAt, s.endedAt) }));
	const total = timed.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);
	const providers = Object.entries(receipt?.receipt.provider_versions ?? {});
	const appliedDigest = receipt?.receipt.plan_sha256 ?? null;

	return (
		<div className="space-y-6" data-slot="job-details-tab">
			{FINDING_KINDS.has(job.job_type) && job.status === "SUCCESS" && (
				<section className="space-y-2">
					<SectionHeading level={3} className={DETAILS_HEADING} title={t("found")} />
					<JobOutcome
						job={{ job_type: job.job_type, status: job.status, execution_metadata: job.execution_metadata }}
						target={{ org, projectSlug: job.project_slug, environmentId: job.environment_id, clusterId: job.cluster_id }}
					/>
				</section>
			)}

			<section className="space-y-1">
				<SectionHeading level={3} className={DETAILS_HEADING} title={t("run")} />
					<FactList>
						<Fact label={t("startedBy")} value={<StartedByText job={job} authorLabel={authorLabel} />} />
						<Fact label={t("through")} value={viaText} />
						<Fact label={t("type")} value={jobTypeLabel(tJobs, job.job_type)} />
						<Fact label={t("runner")} value={job.runner_id ? <JobRunnerLabel runnerId={job.runner_id} runner={job.runner} /> : t("runnerNone")} />
						{job.provider && (
							<Fact
								label={t("cloud")}
								value={
									<span className="inline-flex items-center gap-1.5">
										<ProviderIcon provider={job.provider} size={14} decorative />
										{cloudLabel(job.provider)}
									</span>
								}
							/>
						)}
						{/* A job that started has had at least its first attempt, whatever the retry counter says
						    ("0 of 5" on a job that ran, fidelity audit JOB-5). */}
						<Fact
							label={t("attempts")}
							value={t("attemptsValue", { attempt: Math.max(job.attempts, job.started_at ? 1 : 0), max: job.max_attempts })}
						/>
					</FactList>
			</section>

			<section className="space-y-1">
				<SectionHeading level={3} className={DETAILS_HEADING} title={t("time")} />
					<FactList>
						<Fact label={t("created")} value={<LocalDateTime at={job.created_at} />} />
						<Fact label={t("waited")} value={waited === null ? t("notYet") : formatDuration(waited)} />
						<Fact
							label={t("ran")}
							value={ran === null ? t("notYet") : formatDuration(ran)}
							sub={
								related?.typical_seconds != null
									? t("typical", { duration: formatDuration(related.typical_seconds * 1000), runs: related.typical_runs })
									: undefined
							}
						/>
					</FactList>
				{timed.length > 0 && total > 0 && (
					<div className="space-y-2 pt-2">
						{/* The bar is the table below drawn to scale; the table carries it for a screen reader. */}
						<div className="flex h-2 overflow-hidden rounded-full bg-muted" aria-hidden data-slot="phase-bar">
							{timed.map((s, i) => (
								<span
									key={s.start}
									style={{ width: `${((s.durationMs ?? 0) / total) * 100}%` }}
									className={cn("h-full", i % 2 === 0 ? "bg-text-secondary" : "bg-text-tertiary")}
								/>
							))}
						</div>
						<Table>
							<TableCaption className="sr-only">{t("phasesCaption")}</TableCaption>
							<TableHeader>
								<TableRow>
									<TableHead>{t("phase")}</TableHead>
									<TableHead className="text-right">{t("duration")}</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{timed.map((s) => (
									<TableRow key={s.start}>
										<TableCell className="text-text-primary">{s.phase ? tPhase(s.phase) : tPhase("start")}</TableCell>
										<TableCell className="text-right tabular-nums text-text-secondary">
											{s.durationMs === null ? t("running") : formatDuration(s.durationMs)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</section>

			<section className="space-y-2">
				<SectionHeading level={3} className={DETAILS_HEADING} title={t("versions")} />
				<EngineVersion metadata={meta} />
				{providers.length > 0 && (
						<FactList>
							{providers.map(([name, version]) => (
								<Fact key={name} label={name} value={<span className="font-mono">{version}</span>} />
							))}
							{receipt && <Fact label={t("checksCatalogue")} value={receipt.receipt.catalog_version} />}
						</FactList>
				)}
			</section>

			<section className="space-y-2">
				<SectionHeading level={3} className={DETAILS_HEADING} title={t("inputs")} />
					<FactList>
						{job.configuration_hash && <Fact label={t("configHash")} value={<Copyable value={job.configuration_hash} />} />}
					</FactList>
				<PayloadButton
					value={job.config_snapshot}
					absent={tDetail("noConfig")}
					label={t("viewInputs")}
					onOpen={() => onJson("inputs")}
				/>
			</section>

			{onRetryRelated && (
				<section className="space-y-2" data-slot="related-failed">
					<SectionHeading level={3} className={DETAILS_HEADING} title={t("related")} />
					<Notice tone="problem" action={{ label: uiWords.tryAgain, onSelect: onRetryRelated }}>
						{t("relatedFailed")}
					</Notice>
				</section>
			)}

			{related && (related.chain.length > 1 || related.rerun_of || related.rerun_as) && (
				<section className="space-y-2">
					<SectionHeading level={3} className={DETAILS_HEADING} title={t("related")} />
					<ol className="space-y-1" aria-label={t("related")}>
						{related.rerun_of && (
							<li className="text-ui-sm">
								{t("rerunOf")}{" "}
								<Link href={jobHref(org, related.rerun_of)} className="font-mono underline underline-offset-4">
									{related.rerun_of.slice(0, 8)}
								</Link>
							</li>
						)}
						{related.chain.map((r) => (
							<li key={r.id} className="flex items-baseline gap-2 text-ui-sm" aria-current={r.id === job.id ? "true" : undefined}>
								<span className="w-28 shrink-0 text-text-secondary">{jobTypeLabel(tJobs, r.job_type)}</span>
								{r.id === job.id ? (
									<span className="font-mono text-text-primary">
										{r.id.slice(0, 8)} <span className="font-sans text-text-tertiary">{t("thisJob")}</span>
									</span>
								) : (
									<Link href={jobHref(org, r.id)} className="font-mono underline underline-offset-4">
										{r.id.slice(0, 8)}
									</Link>
								)}
								<span className="text-text-tertiary">{jobStatusLabel(tJobs, r.status)}</span>
							</li>
						))}
						{related.rerun_as && (
							<li className="text-ui-sm">
								{t("rerunAs")}{" "}
								<Link href={jobHref(org, related.rerun_as)} className="font-mono underline underline-offset-4">
									{related.rerun_as.slice(0, 8)}
								</Link>
							</li>
						)}
					</ol>
				</section>
			)}

			{hasReceipt(job) && receipt && (
				<section className="space-y-2">
					<SectionHeading level={3} className={DETAILS_HEADING} title={t("evidence")} />
						<FactList>
							<Fact
								label={t("signed")}
								value={
									<>
										{receipt.algorithm}
										{receipt.key_id && <span className="font-mono text-text-tertiary"> · {receipt.key_id}</span>}
									</>
								}
							/>
							<Fact
								label={t("rekor")}
								value={receipt.rekor ? t("rekorEntry", { index: receipt.rekor.log_index }) : t("rekorNone")}
							/>
							<Fact label={t("seals")} value={t("sealsValue")} />
						</FactList>
					{job.environment_id && (
						<Button
							variant="ghost"
							size="sm"
							nativeButton={false}
							render={<Link href={evidenceReceiptHref(org, job.environment_id)} />}
						>
							<ExternalLink className="mr-1.5 size-3.5" aria-hidden />
							{t("openEvidence")}
						</Button>
					)}
				</section>
			)}

			<section className="space-y-2">
				<SectionHeading level={3} className={DETAILS_HEADING} title={t("ids")} />
					<FactList>
						<Fact label={t("jobId")} value={<Copyable value={job.id} />} />
						{appliedDigest && (
							<Fact
								label={job.job_type === "PLAN" ? t("planDigest") : t("appliedDigest")}
								value={<Copyable value={appliedDigest} />}
							/>
						)}
						{job.traceparent && <Fact label={t("traceId")} value={<Copyable value={traceIdOf(job.traceparent)} />} />}
					</FactList>
				<PayloadButton value={meta} absent={tDetail("noMetadata")} label={t("viewMetadata")} onOpen={() => onJson("metadata")} />
			</section>
		</div>
	);
}

/** The trace id of a W3C `traceparent` (`00-<trace id>-<span id>-<flags>`), or the header as written. */
export function traceIdOf(traceparent: string): string {
	const parts = traceparent.split("-");
	return parts.length === 4 && /^[0-9a-f]{32}$/.test(parts[1]) ? parts[1] : traceparent;
}

/** A button that opens a payload's dialog — or, when the job recorded none, one line saying so. */
function PayloadButton({ value, absent, label, onOpen }: { value: unknown; absent: string; label: string; onOpen: () => void }) {
	const empty = typeof value !== "object" || value === null || Object.keys(value).length === 0;
	if (empty) return <p className="text-ui-sm text-text-tertiary">{absent}</p>;
	return (
		<div>
			<Button variant="outline" size="sm" onClick={onOpen}>
				<Braces className="mr-1.5 size-3.5" aria-hidden />
				{label}
			</Button>
		</div>
	);
}
