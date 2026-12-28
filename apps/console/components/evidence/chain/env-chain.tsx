"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The right pane: the selected environment's chain of custody (SPEC §1). Header (the environment, its
// cloud, region and stage, and a ⋯ menu for everything secondary), the truth sentence in display type
// with one line that says why, AT MOST ONE primary action for the state, then the chain as an ordered
// list. In-chain links (Show checks, Open receipt, Review the changes) are text links, never buttons.

import { useQuery } from "@tanstack/react-query";
import { formatDate, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { PROVIDER_LABELS } from "@repo/ui/provider-icon";
import { SectionHeading } from "@repo/ui/section-heading";
import {
	CircleCheck,
	CircleDashed,
	ClipboardCheck,
	Eye,
	FileSignature,
	GitCompareArrows,
	History,
	ListChecks,
	MoreHorizontal,
	OctagonX,
	UserCheck,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useId } from "react";
import { detectDriftAction, planEnvironmentAction } from "@/app/server/actions/canvas-writes";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { EvidenceDriftCheck } from "@/lib/queries/evidence-history";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceDriftChecks } from "@/lib/query/use-evidence-history";
import { jobDetailHref, projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { inForceOf, stageLabel } from "../evidence-derive";
import type { ModalKey } from "../evidence-url";
import { middleTruncate, useCheckName } from "../modals/evidence-dialog";
import { useCopyLink } from "../use-copy-link";
import { receiptStatement } from "../modals/receipt-dialog";
import { type ChainModel, chainModel, type ChainStep as Step } from "./chain-model";
import { ChainLink, ChainStep } from "./chain-step";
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

/** The right pane for one environment. */
export function EnvChain({
	row,
	org,
	now,
	onOpen,
}: {
	row: EvidenceListRow;
	org: string;
	now: number;
	onOpen: OpenWindow;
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

	return (
		<section aria-labelledby="evidence-chain-heading" className="min-w-0">
			<SectionHeading
				level={2}
				title={
					<span id="evidence-chain-heading" className="font-mono">
						{row.projectName} / {row.environmentName}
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
							<DropdownMenuItem closeOnClick={false} onSelect={copyLink}>
								<span role="status" aria-live="polite">
									{link.state === "copied"
										? t("linkCopied")
										: link.state === "failed"
											? t("linkCopyFailed")
											: t("copyLink")}
								</span>
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => onOpen("export")}>{t("exportProof")}</DropdownMenuItem>
							<DropdownMenuItem render={<Link href={projectHref(org, row.projectSlug ?? row.projectId)} />}>
								{t("openProject")}
							</DropdownMenuItem>
							{row.destroyed ? null : (
								<DropdownMenuItem onSelect={() => recheck.mutate(target)}>{t("checkDriftNow")}</DropdownMenuItem>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
					</div>
				}
			/>

			<Truth model={model} row={row} />

			<PrimaryAction
				model={model}
				pending={preview.isPending}
				onOpen={onOpen}
				onPreview={() => preview.mutate(target)}
			/>

			{model.steps.length > 0 ? (
				<ol className="mt-8" aria-label={t("chainLabel")}>
					{model.steps.map((step, i) => (
						<StepView
							key={`${step.kind}-${i}`}
							step={step}
							row={row}
							last={i === model.steps.length - 1}
							locale={locale}
							onOpen={onOpen}
							checks={checks}
							renewal={renewal}
						/>
					))}
				</ol>
			) : null}

			{model.stillRuns.length > 0 ? (
				<section className="mt-10 border-t border-border pt-6" aria-labelledby={stillRunsId}>
					<p id={stillRunsId} className="text-ui-md font-medium text-text-primary">
						{t("stillRuns", { day: model.stillRunsAt ? formatDate(model.stillRunsAt, "date", zone, locale) : "" })}
					</p>
					<p className="mt-1 text-ui-sm text-text-secondary">{t("stillRunsWhy")}</p>
					<ol className="mt-6" aria-labelledby={stillRunsId}>
						{model.stillRuns.map((step, i) => (
							<StepView
								key={`still-${step.kind}-${i}`}
								step={step}
								row={row}
								last={i === model.stillRuns.length - 1}
								locale={locale}
								onOpen={onOpen}
							/>
						))}
					</ol>
				</section>
			) : null}

			{model.truth === "never" ? (
				<p className="mt-6 border-t border-dashed border-border-strong pt-3 text-ui-sm text-text-tertiary">
					{t("ghostSteps")}
				</p>
			) : null}

			{row.verify ? (
				<p className="mt-8 text-ui-sm text-text-tertiary">
					{t("lastRecorded", { when: formatRelative(row.verify.evaluatedAt, new Date(now), locale) })}
				</p>
			) : null}
		</section>
	);
}

/** The truth sentence in display type, and one line that says why. */
function Truth({ model, row }: { model: ChainModel; row: EvidenceListRow }) {
	const rel = useRelativeTime();
	const t = useTranslations("evidence.truth");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const checkName = useCheckName();
	const when = model.truthAt ? formatDate(model.truthAt, "date", zone, locale) : "";
	const values = {
		when,
		count: row.drift?.drifted ?? 0,
		check: model.failed ? checkName(model.failed.id) : "",
		last: row.drift ? rel(row.drift.scannedAt) : "",
	};
	const drift = !row.drift ? "never" : row.drift.inSync ? "matched" : "changed";
	return (
		<div className="mt-6">
			<p className="font-display text-display-xs leading-tight text-text-primary">{t(`${model.truth}.title`, values)}</p>
			<p className="mt-2 text-ui-md text-text-secondary">
				{t(`${model.truth}.why`, values)}
				{model.truth.startsWith("applied") || model.truth.startsWith("plan")
					? ` ${t(`drift.${drift}`, values)}`
					: ""}
			</p>
		</div>
	);
}

/** The one primary action for the state, if it has one (SPEC §1 table). */
function PrimaryAction({
	model,
	pending,
	onOpen,
	onPreview,
}: {
	model: ChainModel;
	pending: boolean;
	onOpen: OpenWindow;
	onPreview: () => void;
}) {
	const t = useTranslations("evidence.chain.primary");
	switch (model.primary) {
		case "seeFailed":
			return (
				<Button className="mt-5" onClick={() => onOpen("controls", { phase: "attempt" })}>
					{t("seeFailed")}
				</Button>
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

/** One step, in words. */
function StepView({
	step,
	row,
	last,
	locale,
	onOpen,
	checks = [],
	renewal = null,
}: {
	step: Step;
	row: EvidenceListRow;
	last: boolean;
	locale: ReturnType<typeof useFormatLocale>;
	onOpen: OpenWindow;
	/** The drift checks since the apply in force, oldest first (S7); empty while unread. */
	checks?: readonly EvidenceDriftCheck[];
	/** The renewal waiting for the next deploy (S4), named on the tag of the exception it renews. */
	renewal?: { renewsJobId: string | null; expiry: string } | null;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("evidence.chain");
	const checkName = useCheckName();
	const sr = useTranslations("evidence.chain.sr");
	const zone = useDisplayZone();
	const time = (at: string | null) => (at ? formatDate(at, "datetime", zone, locale) : undefined);

	switch (step.kind) {
		case "planned":
			return (
				<ChainStep node={step.node} icon={<ClipboardCheck />} title={t("planned")} time={time(step.at)} srState={sr("done")} last={last}>
					{step.digest ? t("plannedBody", { digest: middleTruncate(step.digest, 6) }) : t("plannedNoDigest")}
				</ChainStep>
			);
		case "checkedBefore": {
			const { summary } = step.report;
			const total = step.report.controls.length;
			const names = step.report.controls.map((c) => checkName(c.id));
			const unique = [...new Set(names)].join(", ");
			return (
				<ChainStep
					node={step.node}
					icon={step.node === "stop" ? <OctagonX /> : <ListChecks />}
					title={step.node === "stop" ? t("stoppedBefore") : t("checkedBefore")}
					time={time(step.at)}
					srState={step.node === "stop" ? sr("failed") : step.node === "warn" ? sr("warn") : sr("done")}
					last={last}
				>
					{step.node === "stop" && step.failed ? (
						<>
							{t("stopBody", { check: checkName(step.failed.id) })}
							{step.failed.findings?.[0] ? (
								<code className="mt-1 block truncate font-mono text-ui-sm text-text-secondary" title={step.failed.findings[0].address}>
									{step.failed.findings[0].address}
								</code>
							) : null}{" "}
						</>
					) : summary.fail === 0 && summary.warn === 0 && summary.not_evaluable === 0 ? (
						<>{t("allPassed", { count: total, names: unique })} </>
					) : (
						<>{t("someNotPassed", { pass: summary.pass, total, warn: summary.warn, gap: summary.not_evaluable })} </>
					)}
					<ChainLink onClick={() => onOpen("controls", { phase: step.node === "stop" ? "attempt" : "before" })}>
						{t("showChecks")}
					</ChainLink>
					{step.exceptionJobId ? (
						<button
							type="button"
							onClick={() => onOpen("exception", { job: step.exceptionJobId ?? "" })}
							className="mt-2 flex w-fit items-center gap-2 rounded-md border border-dashed border-border-strong px-2.5 py-1 text-ui-sm text-text-primary transition-colors hover:bg-surface-sunken"
						>
							{renewal && renewal.renewsJobId === step.exceptionJobId
								? t("exceptionTagRenewed", { when: time(renewal.expiry) ?? "" })
								: t("exceptionTag")}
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
					{step.by ? t("approvedBy", { name: step.by }) : t("approvedSomeone")}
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
					{t(`appliedBody.${statement}`, { runner: step.receipt.receipt.runner ?? t("aRunner") })}{" "}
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
					{t(`afterBody.${step.report.verdict}`)}
					{step.rejudged.length > 0
						? ` ${t("rejudged", { names: [...new Set(step.rejudged.map(checkName))].join(", ") })}`
						: ""}{" "}
					<ChainLink onClick={() => onOpen("controls", { phase: "after" })}>{t("showChecks")}</ChainLink>
				</ChainStep>
			);
		case "keptChecking":
			return (
				<ChainStep node="done" icon={<Eye />} title={t("keptChecking")} time={time(step.at)} srState={sr("done")} last={last}>
					{t("keptBody", { when: rel(step.at) })}
					<TickStrip checks={checks} className="mt-2" />
				</ChainStep>
			);
		case "driftBreak":
			return (
				<ChainStep
					node="break"
					icon={<GitCompareArrows />}
					title={t("changedOutside")}
					time={time(step.at)}
					srState={sr("break")}
					last={last}
				>
					{t("breakBody", { count: step.count })}
					<TickStrip checks={checks} className="mt-2" />
					<ul className="mt-2 space-y-1">
						{step.resources.slice(0, 4).map((d) => (
							<li key={d.address} className="truncate">
								<code className="font-mono text-ui-sm text-text-primary">{d.address}</code>
								<span className="text-ui-sm text-text-secondary">
									{" "}
									{d.kind === "deleted"
										? t("deleted")
										: d.attributes?.length
											? t("changedAttrs", { names: d.attributes.join(", ") })
											: ""}
								</span>
							</li>
						))}
					</ul>
					{step.resources.length > 4 ? (
						<p className="mt-1 text-ui-sm">{t("moreResources", { count: step.resources.length - 4 })}</p>
					) : null}
					<div className="mt-2">
						<ChainLink onClick={() => onOpen("drift")}>{t("reviewChanges")}</ChainLink>
					</div>
				</ChainStep>
			);
	}
}
