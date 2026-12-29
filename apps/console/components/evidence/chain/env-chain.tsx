"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The right pane: the selected environment's chain of custody (SPEC §1, approved 2026-12-26). Header
// (the cloud's mark, `project / env` with the environment in mono, its cloud, region and stage, a quiet
// History button and a ⋯ menu for everything secondary), the truth sentence in display type with one
// line that says why, AT MOST ONE primary action for the state, then the chain as an ordered list of
// its six links — Planned, Checked before apply, Approved (or "No approval needed"), Applied and
// signed, Checked after apply, Kept checking — each saying its absence in words when it has no data.
// In-chain links (Show checks, Open receipt, Review the changes) are text links, never buttons.

import { useQuery } from "@tanstack/react-query";
import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { PROVIDER_LABELS, ProviderIcon } from "@repo/ui/provider-icon";
import { SectionHeading } from "@repo/ui/section-heading";
import {
	CircleCheck,
	CircleDashed,
	ChevronRight,
	ClipboardCheck,
	Clock,
	Eye,
	FileSignature,
	GitCompareArrows,
	History,
	ListChecks,
	MoreHorizontal,
	Square,
	Stamp,
	User,
	UserCheck,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useId } from "react";
import { detectDriftAction, planEnvironmentAction } from "@/app/server/actions/canvas-writes";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { DRIFT_CADENCE_MS, tierForStage } from "@/lib/drift/schedule";
import type { EvidenceDriftCheck } from "@/lib/queries/evidence-history";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceDriftChecks } from "@/lib/query/use-evidence-history";
import { jobDetailHref, projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import type { VerifyReport } from "@/types/jsonb.types";
import { endOfDayIn } from "@/lib/evidence/as-of";
import { RegionError } from "@repo/ui/region-error";
import { StatusBadge } from "@repo/ui/status-badge";
import { Skeleton } from "@repo/ui/skeleton";
import { inForceOf, stageLabel } from "../evidence-derive";
import type { ModalKey } from "../evidence-url";
import { useCheckName } from "../modals/evidence-dialog";
import { useCopyLink } from "../use-copy-link";
import { receiptStatement } from "../modals/receipt-dialog";
import { asOfSteps, type ChainModel, chainModel, type ChainStep as Step, type TruthKey } from "./chain-model";
import { ChainLink, ChainStep } from "./chain-step";
import { useApprovedText, useCountsText } from "./chain-words";
import { TickStrip } from "./tick-strip";
import { useDisplayZone, useRelativeTime } from "@/components/time/relative-time";

/** A provider's display name, or the raw value for one the label map does not know. */
export function cloudLabel(provider: string | null): string {
	if (!provider) return "";
	const known = Object.entries(PROVIDER_LABELS).find(([slug]) => slug === provider);
	return known ? known[1] : provider;
}

/** What opening a window from the chain needs: the window and its own params. */
export type OpenWindow = (open: ModalKey, extra?: Record<string, string>) => void;

/** A digest as the chain shows it: its first eight characters in two groups ("a3f9 c21e"). */
export function digestShort(digest: string): string {
	return `${digest.slice(0, 4)} ${digest.slice(4, 8)}`;
}

/** An identifier inside a step's sentence (`<mono>` in the message). */
function mono(chunks: ReactNode) {
	return <code className="font-mono text-ui-sm text-text-primary">{chunks}</code>;
}

/** The checks oldest first, split at the first that found changes: the run that matched, and the rest. */
export function splitAtBreak(checks: readonly EvidenceDriftCheck[]): { matched: EvidenceDriftCheck[]; changed: EvidenceDriftCheck[] } {
	const first = checks.findIndex((c) => !c.inSync);
	return first < 0 ? { matched: [...checks], changed: [] } : { matched: checks.slice(0, first), changed: checks.slice(first) };
}

/** The right pane for one environment. */
export function EnvChain({
	row,
	org,
	now,
	at = null,
	onOpen,
	onAsOf,
}: {
	row: EvidenceListRow;
	org: string;
	now: number;
	/** "As of" a day (`at=`, SPEC §2.6): the chain as it stood at its end; null is today. */
	at?: string | null;
	onOpen: OpenWindow;
	/** Shows the chain as of a day, or back to today (null). */
	onAsOf?: (day: string | null) => void;
}) {
	const t = useTranslations("evidence.chain");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const router = useRouter();
	const model = chainModel(row, now);
	const stillRunsId = useId();
	const live = inForceOf(row);
	// The drift checks since the apply in force, for the ticks (S7). The page falls back to the last
	// check alone while they load or when the read fails.
	const driftChecks = useEvidenceDriftChecks(row.environmentId, Boolean(row.drift) && !row.destroyed);
	const since = live?.at ?? null;
	const checks = (driftChecks.data?.checks ?? []).filter((c) => !since || c.at >= since);
	// A renewal waiting for the next deploy (S4), named on the exception's tag. Read only while an
	// exception is in force; the tag says nothing extra while it reads or if the read fails.
	const exceptionContext = useQuery({
		...orpc.evidence.exceptionContext.queryOptions({ input: { environmentId: row.environmentId } }),
		enabled: row.exceptions.some((e) => e.active),
	});
	const renewal = exceptionContext.data?.renewal ?? null;
	const target = { projectId: row.projectId, environmentId: row.environmentId };
	const recheck = useActionMutation(detectDriftAction, {
		invalidates: [orpc.evidence.page.key()],
		// The check runs as a job; the chain shows its answer only when it finishes.
		outcome: { on: "elsewhere", say: () => t("recheckQueued") },
	});
	const preview = useActionMutation(planEnvironmentAction, {
		invalidates: [orpc.evidence.page.key()],
		// The plan's own page is the answer: it opens there.
		outcome: { on: "screen" },
		onSuccess: (data) => router.push(jobDetailHref(org, data.jobId)),
	});
	const place = [cloudLabel(row.provider), row.region, stageLabel(row.stage)].filter(Boolean).join(" · ");

	// Copying the link is confirmed on the menu item itself, which stays open to say so.
	const link = useCopyLink();
	/** Copies a link to this chain (the page with this environment selected). */
	const copyLink = () => {
		const url = new URL(window.location.href);
		for (const p of ["open", "phase", "check", "mode", "job", "from", "scope"]) url.searchParams.delete(p);
		link.copy(url.toString());
	};
	const steps = { row, locale, onOpen, checks, renewal, onRecheck: () => recheck.mutate(target), rechecking: recheck.isPending };

	return (
		<section aria-labelledby="evidence-chain-heading" className="min-w-0">
			<div className="flex items-start gap-3">
				<span
					aria-hidden
					className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-background"
				>
					{row.provider ? <ProviderIcon provider={row.provider} size={18} decorative /> : null}
				</span>
				<SectionHeading
					level={2}
					className="min-w-0 flex-1"
					title={
						<span id="evidence-chain-heading">
							{row.projectName} <span className="font-normal text-text-tertiary">/</span>{" "}
							<span className="font-mono font-normal">{row.environmentName}</span>
						</span>
					}
					description={place}
					actions={
						<div className="flex items-center gap-1">
							{live ? (
								<Button variant="ghost" size="sm" onClick={() => onOpen("history")}>
									<History aria-hidden />
									{t("history")}
								</Button>
							) : null}
							<DropdownMenu>
								<DropdownMenuTrigger
									render={
										<Button variant="ghost" size="icon" className="size-8" aria-label={t("more")}>
											<MoreHorizontal />
										</Button>
									}
								/>
								<DropdownMenuContent align="end">
									{model.truth === "never" ? null : (
										<DropdownMenuItem onSelect={() => onOpen("export", { scope: "env" })}>{t("exportThis")}</DropdownMenuItem>
									)}
									<DropdownMenuItem closeOnClick={false} onSelect={copyLink}>
										<span role="status" aria-live="polite">
											{link.state === "copied"
												? t("linkCopied")
												: link.state === "failed"
													? t("linkCopyFailed")
													: t("copyLink")}
										</span>
									</DropdownMenuItem>
									<DropdownMenuItem render={<Link href={projectHref(org, row.projectSlug ?? row.projectId)} />}>
										{t("openProject")}
									</DropdownMenuItem>
									{row.destroyed || model.truth === "never" ? null : (
										<DropdownMenuItem onSelect={() => recheck.mutate(target)}>{t("checkDriftNow")}</DropdownMenuItem>
									)}
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
					}
				/>
			</div>

			{at ? (
				<AsOfChain row={row} day={at} locale={locale} onOpen={onOpen} onBack={() => onAsOf?.(null)} />
			) : (
				<>
					<Truth model={model} row={row} />

					<PrimaryAction
						model={model}
						stoppedJobId={model.truth === "stopped" ? (row.verify?.jobId ?? null) : null}
						pending={preview.isPending}
						onOpen={onOpen}
						onPreview={() => preview.mutate(target)}
					/>

					{model.truth === "never" ? (
						<ol className="mt-6" aria-label={t("chainLabel")}>
							{(["planned", "checkedBefore", "approved", "appliedSigned", "checkedAfter", "keptChecking"] as const).map((key, i, all) => (
								<ChainStep key={key} node="ghost" icon={<CircleDashed />} title={t(key)} srState={t("sr.notYet")} last={i === all.length - 1} />
							))}
						</ol>
					) : null}

					{model.stillRuns.length > 0 ? (
						<p className="mt-6 font-mono text-ui-2xs uppercase tracking-widest text-text-tertiary">
							{t("latestAttempt", { when: model.truthAt ? formatRecentDate(model.truthAt, "datetime", undefined, zone, locale) : "" })}
						</p>
					) : null}

					{model.steps.length > 0 ? (
						<ol className={model.stillRuns.length > 0 ? "mt-3" : "mt-6"} aria-label={model.stillRuns.length > 0 ? t("latestAttemptLabel") : t("chainLabel")}>
							{model.steps.map((step, i) => (
								<StepView key={`${step.kind}-${i}`} step={step} last={i === model.steps.length - 1} {...steps} />
							))}
						</ol>
					) : null}

					{model.stillRuns.length > 0 ? (
						<section className="mt-4" aria-labelledby={stillRunsId}>
							<p id={stillRunsId} className="font-mono text-ui-2xs uppercase tracking-widest text-text-tertiary">
								{t("inForce", { when: model.stillRunsAt ? formatRecentDate(model.stillRunsAt, "datetime", undefined, zone, locale) : "" })}
							</p>
							<ol className="mt-3" aria-labelledby={stillRunsId}>
								{model.stillRuns.map((step, i) => (
									<StepView key={`still-${step.kind}-${i}`} step={step} last={i === model.stillRuns.length - 1} {...steps} />
								))}
							</ol>
						</section>
					) : null}
				</>
			)}
		</section>
	);
}

/** A day (`YYYY-MM-DD`) as the reader's calendar writes it. */
function asOfDay(day: string, zone: string | undefined, locale: ReturnType<typeof useFormatLocale>): string {
	return formatRecentDate(endOfDayIn(day, zone) ?? day, "date", undefined, zone, locale);
}

/**
 * The chain as it stood at the end of `day` (SPEC §2.6, the approved mockup's as-of view): a dashed
 * note naming the day with "Back to today", the truth — the apply then in force, or nothing deployed
 * yet — and that apply's chain from plan to signed receipt, read by `evidence.asOf`. Later applies and
 * drift checks are left out; every window it opens shows that apply's receipt.
 */
function AsOfChain({
	row,
	day,
	locale,
	onOpen,
	onBack,
}: {
	row: EvidenceListRow;
	day: string;
	locale: ReturnType<typeof useFormatLocale>;
	onOpen: OpenWindow;
	onBack: () => void;
}) {
	const t = useTranslations("evidence.chain.asOf");
	const zone = useDisplayZone();
	const end = endOfDayIn(day, zone);
	const read = useQuery({
		...orpc.evidence.asOf.queryOptions({ input: { at: (end ?? new Date(0)).toISOString(), environmentId: row.environmentId } }),
		enabled: end !== null,
	});
	const when = asOfDay(day, zone, locale);
	const then = read.data?.rows.find((r) => r.environmentId === row.environmentId) ?? null;
	const live = then ? inForceOf(then) : null;
	const steps = then ? asOfSteps(then) : [];
	// Every window from this chain is about the apply then in force: its receipt, from History's walk.
	const openThen: OpenWindow = () => {
		if (live) onOpen("receipt", { job: live.jobId, from: "history" });
	};

	return (
		<>
			<div role="status" className="mt-4 flex items-center gap-2.5 rounded-md border border-dashed border-border-strong px-3 py-2 text-ui-sm text-text-secondary">
				<Clock aria-hidden className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1">{t.rich("note", { when, b: (chunks: ReactNode) => <b className="font-medium text-text-primary">{chunks}</b> })}</span>
				<Button variant="ghost" size="xs" onClick={onBack}>
					{t("back")}
				</Button>
			</div>
			{read.isPending && end ? (
				<div className="mt-6 space-y-3" aria-busy="true" aria-label={t("loading")}>
					<Skeleton className="h-7 w-3/4" />
					<Skeleton className="h-4 w-1/2" />
					<Skeleton className="mt-6 h-24 w-full" />
				</div>
			) : read.isError ? (
				<div className="mt-6">
					<RegionError title={t("errorTitle")} description={t("errorDescription")} onRetry={() => void read.refetch()} />
				</div>
			) : !live ? (
				<TruthText title={t("nothing", { when })} why={t("nothingWhy")} />
			) : (
				<>
					<TruthText title={t("inForce", { when: formatRecentDate(live.at, "date", undefined, zone, locale) })} why={t("why")} />
					<ol className="mt-6" aria-label={t("chainLabel", { when })}>
						{steps.map((step, i) => (
							<StepView
								key={`asof-${step.kind}-${i}`}
								step={step}
								last={i === steps.length - 1}
								row={then ?? row}
								locale={locale}
								onOpen={openThen}
								checks={[]}
								renewal={null}
								onRecheck={() => {}}
								rechecking={false}
							/>
						))}
					</ol>
				</>
			)}
		</>
	);
}

/** The truth sentence in display type, and one line that says why. */
function Truth({ model, row }: { model: ChainModel; row: EvidenceListRow }) {
	const rel = useRelativeTime();
	const t = useTranslations("evidence.truth");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const checkName = useCheckName();
	const day = (at: string | null | undefined) => (at ? formatRecentDate(at, "date", undefined, zone, locale) : "");
	const ending = model.exceptionJobId ? row.exceptions.find((e) => e.jobId === model.exceptionJobId) : undefined;
	const values = {
		when: day(model.truthAt),
		applied: day(model.appliedAt),
		ends: ending?.expiry ? formatRecentDate(ending.expiry, "datetime", undefined, zone, locale) : "",
		left: ending?.expiry ? rel(ending.expiry) : "",
		count: row.drift?.drifted ?? 0,
		check: model.failed ? checkName(model.failed.id, model.failed.title).toLocaleLowerCase(locale) : "",
		last: row.drift ? rel(row.drift.scannedAt) : "",
	};
	const drift = !row.drift ? "never" : row.drift.inSync ? "matched" : "changed";
	const truth = model.truth;
	// An applied truth says why by what the drift checks found; every other one has one sentence.
	if (truth === "appliedSigned" || truth === "appliedUnsigned") {
		return <TruthText title={t(`${truth}.title`, values)} why={t(`${truth}.why.${drift}`, values)} />;
	}
	const key = sentenceKey(truth, model.appliedAt != null);
	return <TruthText title={t(`${key}.title`, values)} why={t(`${key}.why`, values)} />;
}

/** The truth keys with one `title` and one `why` sentence. */
type SentenceKey =
	| Exclude<TruthKey, "appliedSigned" | "appliedUnsigned">
	| "stoppedApplied"
	| "driftedApplied"
	| "endingApplied";

/** The sentence for a truth: with an apply on record, the stopped, drifted and ending ones name it. */
function sentenceKey(truth: Exclude<TruthKey, "appliedSigned" | "appliedUnsigned">, applied: boolean): SentenceKey {
	if (!applied) return truth;
	switch (truth) {
		case "stopped":
			return "stoppedApplied";
		case "drifted":
			return "driftedApplied";
		case "ending":
			return "endingApplied";
		default:
			return truth;
	}
}

/** The truth sentence in display type, and its one line of why. */
function TruthText({ title, why }: { title: string; why: string }) {
	return (
		<div className="mt-5">
			<p className="max-w-[44ch] font-display text-display-2xs font-semibold leading-statement tracking-display text-text-primary">{title}</p>
			<p className="mt-1.5 max-w-[72ch] text-ui-md leading-relaxed text-text-secondary">{why}</p>
		</div>
	);
}

/** The one primary action for the state, if it has one (SPEC §1 table). */
function PrimaryAction({
	model,
	stoppedJobId,
	pending,
	onOpen,
	onPreview,
}: {
	model: ChainModel;
	/** The stopped attempt's job, which "Deploy with an exception…" re-queues; null when none. */
	stoppedJobId: string | null;
	pending: boolean;
	onOpen: OpenWindow;
	onPreview: () => void;
}) {
	const t = useTranslations("evidence.chain.primary");
	switch (model.primary) {
		case "seeFailed":
			// The stopped state's primary, with its secondary beside it and visible (SPEC §1 table).
			return (
				<div className="mt-5 flex flex-wrap items-center gap-2">
					<Button onClick={() => onOpen("controls", { phase: "attempt" })}>{t("seeFailed")}</Button>
					{stoppedJobId ? (
						<Button variant="outline" onClick={() => onOpen("exception", { mode: "new", job: stoppedJobId })}>
							<Stamp aria-hidden />
							{t("deployWithException")}
						</Button>
					) : null}
				</div>
			);
		case "reviewChanges":
			return (
				<Button className="mt-5" onClick={() => onOpen("drift")}>
					{t("reviewChanges")}
				</Button>
			);
		case "reviewException":
			return (
				<Button className="mt-5" onClick={() => onOpen("exception", model.exceptionJobId ? { job: model.exceptionJobId } : {})}>
					{t("reviewException")}
				</Button>
			);
		case "previewDeploy":
			return (
				<Button className="mt-5" pending={pending} onClick={onPreview}>
					{t("previewDeploy")}
				</Button>
			);
		default:
			return null;
	}
}

/** How the plan-time checks came out, in one sentence that names the checks. */
function useCheckedText(): (report: VerifyReport, excepted: boolean) => string {
	const t = useTranslations("evidence.chain");
	const locale = useFormatLocale();
	const checkName = useCheckName();
	return (report, excepted) => {
		const name = (id: string, title: string) => checkName(id, title);
		const total = report.controls.length;
		const failed = report.controls.find((c) => c.status === "fail");
		const gap = report.controls.find((c) => c.status === "not_evaluable");
		const warned = report.controls.find((c) => c.status === "warn");
		if (failed && excepted) return t("exceptedBody", { pass: report.summary.pass, total, check: name(failed.id, failed.title) });
		if (gap) return t("gapBody", { pass: report.summary.pass, total, check: name(gap.id, gap.title) });
		if (warned) return t("warnBody", { count: total, check: name(warned.id, warned.title) });
		const names = [...new Set(report.controls.map((c) => name(c.id, c.title).toLocaleLowerCase(locale)))].join(", ");
		return t("allPassed", { count: total, names });
	};
}

/** One step, in words. */
function StepView({
	step,
	row,
	last,
	locale,
	onOpen,
	checks,
	renewal,
	onRecheck,
	rechecking,
}: {
	step: Step;
	row: EvidenceListRow;
	last: boolean;
	locale: ReturnType<typeof useFormatLocale>;
	onOpen: OpenWindow;
	/** The drift checks since the apply in force, oldest first (S7); empty while unread. */
	checks: readonly EvidenceDriftCheck[];
	/** The renewal waiting for the next deploy (S4), named on the tag of the exception it renews. */
	renewal: { renewsJobId: string | null; expiry: string } | null;
	onRecheck: () => void;
	rechecking: boolean;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("evidence.chain");
	const checkName = useCheckName();
	const countsText = useCountsText();
	const approvedText = useApprovedText();
	const checkedText = useCheckedText();
	const sr = useTranslations("evidence.chain.sr");
	const zone = useDisplayZone();
	const time = (at: string | null) => (at ? formatRecentDate(at, "datetime", undefined, zone, locale) : undefined);
	const live = inForceOf(row);
	const digest = live?.receipt.receipt.plan_sha256 || null;
	const cadence = t(`cadence.${tierForStage(row.stage)}`, { hours: DRIFT_CADENCE_MS[tierForStage(row.stage)] / 3_600_000 });

	switch (step.kind) {
		case "planned": {
			return (
				<ChainStep node={step.node} icon={<ClipboardCheck />} title={t("planned")} time={time(step.at)} srState={sr("done")} last={last}>
					{step.plan
						? t.rich(step.plan.by ? "plannedBy" : "plannedJob", {
								mono,
								job: step.jobId.slice(0, 8),
								by: step.plan.by ?? "",
								changes: step.plan.counts ? countsText(step.plan.counts) : t("counts.unknown"),
							})
						: t.rich("plannedJobOnly", { mono, job: step.jobId.slice(0, 8) })}{" "}
					{step.digest ? (
						<span className="inline-flex items-center gap-1 align-middle">
							{t("digest")}{" "}
							<code title={step.digest} className="font-mono text-ui-sm text-text-primary">
								{digestShort(step.digest)}
							</code>
							<CopyButton text={step.digest} className="ml-0.5 inline-flex size-5 items-center justify-center" />
						</span>
					) : (
						t("plannedNoDigest")
					)}
				</ChainStep>
			);
		}
		case "checkedBefore": {
			const excepted = step.exceptionJobId !== null;
			const waiver = step.exceptionJobId ? row.exceptions.find((w) => w.jobId === step.exceptionJobId) : undefined;
			const waived = step.report.controls.find((c) => c.status === "fail");
			return (
				<ChainStep
					node={step.node}
					icon={step.node === "stop" ? <Square className="fill-current" /> : <ListChecks />}
					title={step.node === "stop" ? t("stoppedBefore") : t("checkedBefore")}
					time={time(step.at)}
					srState={step.node === "stop" ? sr("failed") : step.node === "warn" ? sr("warn") : sr("done")}
					last={last}
				>
					{step.node === "stop" && step.failed ? (
						<>
							<span className="font-medium text-text-primary">{t("stopLead", { check: checkName(step.failed.id, step.failed.title) })}</span>{" "}
							{step.failed.findings?.[0] ? (
								<>
									{t("stopFinding", { message: step.failed.findings[0].message })}{" "}
									<code className="font-mono text-ui-sm text-text-primary">{step.failed.findings[0].address}</code>
									{". "}
								</>
							) : null}
							{t("stopTail")}{" "}
						</>
					) : (
						<>{checkedText(step.report, excepted)} </>
					)}
					<ChainLink onClick={() => onOpen("controls", { phase: step.node === "stop" ? "attempt" : "before" })}>
						{step.node === "stop" ? t("primary.seeFailed") : t("showChecks")}
					</ChainLink>
					{step.exceptionJobId ? (
						<button
							type="button"
							onClick={() => onOpen("exception", { job: step.exceptionJobId ?? "" })}
							className="mt-2.5 flex w-full max-w-[620px] items-start gap-2.5 rounded-md border border-dashed border-border-strong px-3 py-2 text-left text-ui-sm transition-colors hover:bg-surface-sunken"
						>
							{/* A dot, the owner and a chevron, as the mockup's tag: it reads as something to open. */}
							<StatusBadge status="caution" tier="caution" showLabel={false} className="mt-1 shrink-0" aria-hidden />
							<span className="min-w-0 flex-1">
								<span className="block font-medium text-text-primary">
									{t("exceptionTagTitle", { check: waived ? checkName(waived.id, waived.title).toLocaleLowerCase(locale) : "" })}
								</span>
								<span className="block text-text-secondary">
									{renewal && renewal.renewsJobId === step.exceptionJobId
										? t("exceptionTagRenewed", { when: time(renewal.expiry) ?? "" })
										: waiver?.expiry
											? t("exceptionTagUntil", { when: time(waiver.expiry) ?? "", left: rel(waiver.expiry) })
											: t("exceptionTag")}
									{waiver?.byName ? ` ${t("exceptionTagOwner", { name: waiver.byName })}` : null}
								</span>
							</span>
							<ChevronRight aria-hidden className="size-3.5 shrink-0 self-center text-text-tertiary" />
						</button>
					) : null}
				</ChainStep>
			);
		}
		case "notHappened":
			return (
				<ChainStep
					node="ghost"
					icon={<CircleDashed />}
					title={step.step === "approval" ? t("approvalSkipped") : t("applySkipped")}
					srState={sr("notHappened")}
					last={last}
				>
					{t("didNotHappen")}
				</ChainStep>
			);
		case "approved":
			return (
				<ChainStep node="done" icon={<UserCheck />} title={t("approved")} time={time(step.at)} srState={sr("done")} last={last}>
					{approvedText(step.approval)}{" "}
					{digest ? t("approvedBound", { digest: digestShort(digest) }) : null}
				</ChainStep>
			);
		case "noApproval":
			return (
				<ChainStep node="done" icon={<User />} title={t("noApproval")} time={time(step.at)} srState={sr("done")} last={last}>
					{step.by ? t("noApprovalBy", { name: step.by }) : t("noApprovalBody")}
				</ChainStep>
			);
		case "applied": {
			const statement = receiptStatement(step.receipt, row.signature);
			return (
				<ChainStep
					node={statement === "unsigned" || statement === "altered" ? "warn" : "done"}
					icon={<FileSignature />}
					title={statement === "unsigned" ? t("appliedUnsigned") : statement === "altered" ? t("appliedAltered") : t("appliedSigned")}
					time={time(step.at)}
					srState={sr("done")}
					last={last}
				>
					{t.rich(`appliedBody.${statement}`, {
						mono,
						job: step.jobId.slice(0, 8),
						runner: step.receipt.receipt.runner ?? t("aRunner"),
					})}{" "}
					{step.receipt.rekor ? `${t("loggedPublicly")} ` : null}
					<ChainLink onClick={() => onOpen("receipt")}>{t("openReceipt")}</ChainLink>
				</ChainStep>
			);
		}
		case "checkedAfter":
			return (
				<ChainStep
					node={step.node}
					icon={<CircleCheck />}
					title={t("checkedAfter")}
					time={time(step.at)}
					srState={step.node === "stop" ? sr("failed") : step.node === "warn" ? sr("warn") : sr("done")}
					last={last}
				>
					{step.rejudged.length > 0
						? t("rejudged", { names: [...new Set(step.rejudged.map((id) => checkName(id)))].join(", ") })
						: t(`afterBody.${step.report.verdict}`)}{" "}
					{t("sealed")}{" "}
					<ChainLink onClick={() => onOpen("controls", { phase: "after" })}>{t("showChecks")}</ChainLink>
				</ChainStep>
			);
		case "afterNotRecorded":
			return (
				<ChainStep node="ghost" icon={<CircleDashed />} title={t("checkedAfter")} srState={sr("notRecorded")} last={last}>
					{t("afterNotRecorded")}
				</ChainStep>
			);
		case "keptChecking": {
			const { matched } = splitAtBreak(checks);
			const shown = step.matchedOnly ? matched : checks;
			if (step.matchedOnly && shown.length === 0) return null;
			const until = shown.at(-1)?.at ?? step.at;
			return (
				<ChainStep
					node="done"
					icon={<Eye />}
					title={t("keptChecking")}
					time={step.matchedOnly ? undefined : t("lastCheck", { when: rel(step.at) })}
					srState={sr("done")}
					last={last}
				>
					<span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1">
						<TickStrip checks={shown} summary={false} />
						<span>
							{step.matchedOnly
								? t("matchedUntil", { count: shown.length, when: time(until) ?? "" })
								: shown.length > 0 && live
									? t("matchedSince", { since: formatRecentDate(live.at, "date", undefined, zone, locale), cadence })
									: t("keptBody", { when: rel(step.at) })}
						</span>
					</span>
				</ChainStep>
			);
		}
		case "neverChecked":
			return (
				<ChainStep node="ghost" icon={<Eye />} title={t("keptChecking")} srState={sr("neverChecked")} last={last}>
					{t("neverCheckedBody")}{" "}
					{rechecking ? <span className="text-text-tertiary">{t("checking")}</span> : <ChainLink onClick={onRecheck}>{t("checkNow")}</ChainLink>}
				</ChainStep>
			);
		case "driftBreak": {
			const { changed } = splitAtBreak(checks);
			return (
				<ChainStep
					node="break"
					icon={<GitCompareArrows />}
					title={t("changedOutside")}
					time={time(changed[0]?.at ?? step.at)}
					srState={sr("break")}
					last={last}
				>
					<span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1">
						<TickStrip checks={changed} summary={false} />
						<span>
							<span className="font-medium text-text-primary">{t("breakLead", { count: step.count })}</span>{" "}
							{changed.length > 0 ? t("breakSince", { checks: changed.length }) : null} {t("lastCheckSentence", { when: rel(step.at) })}{" "}
							<ChainLink onClick={() => onOpen("drift")}>{t("reviewChanges")}</ChainLink>
						</span>
					</span>
					<ul className="mt-2.5 max-w-xl space-y-1 rounded-md border border-border bg-background px-3 py-2">
						{step.resources.slice(0, 4).map((d) => (
							<li key={d.address} className="flex min-w-0 items-baseline justify-between gap-4">
								<code className="truncate font-mono text-ui-sm text-text-primary" title={d.address}>
									{d.address}
								</code>
								<span className="shrink-0 font-mono text-ui-xs text-text-secondary">
									{d.kind === "deleted" ? t("deleted") : d.attributes?.length ? d.attributes.join(", ") : ""}
								</span>
							</li>
						))}
						{step.resources.length > 4 ? (
							<li className="text-ui-sm text-text-secondary">{t("moreResources", { count: step.resources.length - 4 })}</li>
						) : null}
					</ul>
				</ChainStep>
			);
		}
	}
}
