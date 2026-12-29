"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FOUR-STEP OUTCOME (approvals final design 2026-12-26 §1, from direction C): a decided request in
// the pane reads Request → Decision → Run → After, four cells (2 × 2 below `xl`). Every fact is read
// from rows that exist — the request, its decision, the job that used it (status, times, first error
// line) and that job's signed receipt — through `approvals.get`, never inferred.

import { formatDuration, formatRecentDate } from "@repo/format";
import { cn } from "@repo/ui/utils";
import { Check, CircleX, FileCheck2, Minus } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { failureHeadline } from "@/components/jobs/job-failure-summary";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import { personInSentence } from "./approval-person";
import { useDisplayZone } from "@/components/time/relative-time";

/**
 * One cell: a small uppercase step name, a first line, and what backs it. From `xl` the four sit in one
 * row (the approved mockup's `.chain`), each after the first joined to the one before by a chevron on
 * the hairline between them (fidelity audit APR-9); below `xl` they stack, hairlines only.
 */
function Step({ name, children, failed = false, first = false }: { name: string; children: ReactNode; failed?: boolean; first?: boolean }) {
	return (
		<li
			className={cn(
				"relative flex min-w-0 flex-col justify-center gap-[3px] border-border py-[11px] pr-3.5 pl-[18px] [&:not(:first-child)]:border-t xl:[&:not(:first-child)]:border-t-0 xl:[&:not(:first-child)]:border-l",
				failed && "bg-surface-sunken",
			)}
		>
			{first ? null : (
				<span
					aria-hidden
					className="absolute top-1/2 left-[-1px] hidden size-[9px] -translate-x-1/2 -translate-y-1/2 rotate-45 border-t border-r border-border-strong bg-surface xl:block"
				/>
			)}
			<p className="font-mono text-ui-xs uppercase tracking-wide text-text-tertiary">{name}</p>
			<div className="space-y-0.5 text-ui-md text-text-primary">{children}</div>
		</li>
	);
}

/** A secondary line inside a cell. */
function Sub({ children }: { children: ReactNode }) {
	return <p className="text-ui-sm text-text-secondary">{children}</p>;
}

/** A refusal before apply: the verifier stopped it, or the runner says nothing was applied. */
const NOTHING_APPLIED = /^\s*verify:|nothing was applied|before apply/i;

/**
 * What the strip says about a run that failed (the approved mockup's failed state, re-audit 3): a short
 * reason for the Run cell — the verdict's own plain-words headline, never the raw error, which stays in
 * the job log the cell links to — and whether the After cell may say nothing was left half-applied.
 * That is said only when the error shows the run stopped before applying; an apply that failed part
 * way leaves what it made, and the strip must not say otherwise.
 */
export function failedRunFacts(error: string | null): { reason: string | null; nothingApplied: boolean } {
	return { reason: failureHeadline([], error, null), nothingApplied: error !== null && NOTHING_APPLIED.test(error) };
}

/** The four-step strip for a plan approval that no longer waits. */
export function ApprovalOutcome({ approval, orgSlug, viewerId }: { approval: ApprovalDetail; orgSlug: string; viewerId: string | null }) {
	const t = useTranslations("approvals.strip");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	// "29 Dec, 04:05", the year only when it is not this one (re-audit 3: the strip printed it always).
	const when = (iso: string | null) => formatRecentDate(iso, "datetime", undefined, zone, locale);
	const approver = personInSentence({ userId: approval.approver_user_id, name: approval.approver_name }, viewerId, { you: t("you"), fallback: t("aTeammate") });
	const run = approval.outcome;
	const ran = run !== null;
	const failed = run?.job_status === "FAILED";
	const failure = failed ? failedRunFacts(run.job_error) : null;

	let decision: ReactNode;
	switch (approval.status) {
		case "approved":
		case "consumed":
			decision = (
				<>
					<p className="flex items-center gap-1.5">
						<Check aria-hidden className="size-3.5" />
						{t("approvedBy", { name: approver })}
					</p>
					<Sub>{when(approval.decided_at)}</Sub>
				</>
			);
			break;
		case "rejected":
			decision = (
				<>
					<p className="flex items-center gap-1.5">
						<CircleX aria-hidden className="size-3.5" />
						{t("deniedBy", { name: approver })}
					</p>
					<Sub>{when(approval.decided_at)}</Sub>
				</>
			);
			break;
		case "expired":
			decision = (
				<>
					<p>{approval.approver_user_id ? t("approvedThenExpired", { name: approver }) : t("expiredUndecided")}</p>
					<Sub>{when(approval.expires_at)}</Sub>
				</>
			);
			break;
		case "superseded":
			decision = <p>{t("replaced")}</p>;
			break;
		case "pending":
			decision = null;
	}

	const runCell = ran ? (
		<>
			<p>{t(`job.${run.job_status === "SUCCESS" || run.job_status === "FAILED" || run.job_status === "CANCELLED" ? run.job_status : "RUNNING"}`)}</p>
			<Sub>
				<Link className="underline underline-offset-2" href={`/${orgSlug}/~/jobs/${run.job_id}`}>
					{t("jobLink", { id: run.job_id.slice(0, 8) })}
				</Link>
				{run.job_started_at && run.job_completed_at
					? ` · ${formatDuration(Date.parse(run.job_completed_at) - Date.parse(run.job_started_at), locale)}`
					: null}
			</Sub>
			{failure?.reason ? (
				<p className="line-clamp-2 text-ui-sm [overflow-wrap:anywhere] text-text-secondary" title={run.job_error ?? undefined} data-slot="run-reason">
					{failure.reason}
				</p>
			) : null}
			{run.job_completed_at ? <Sub>{when(run.job_completed_at)}</Sub> : null}
		</>
	) : (
		<p className="flex items-center gap-1.5 text-text-secondary">
			<Minus aria-hidden className="size-3.5" />
			{approval.status === "approved" ? t("notUsedYet") : t("nothingRan")}
		</p>
	);

	const after = failure ? (
		<>
			<p>{t("noReceipt")}</p>
			<Sub>{failure.nothingApplied ? t("nothingHalfApplied") : t("appliedStays")}</Sub>
		</>
	) : run?.has_receipt ? (
		<>
			<p className="flex items-center gap-1.5">
				<FileCheck2 aria-hidden className="size-3.5" />
				{t("receiptSigned")}
			</p>
			<Sub>{t("receiptSub")}</Sub>
		</>
	) : (
		<p className="text-text-tertiary">{ran ? t("noReceipt") : t("nothingToRecord")}</p>
	);

	return (
		<ol aria-label={t("label")} data-slot="approval-outcome" className="grid overflow-hidden rounded-md border bg-surface xl:grid-cols-[minmax(0,1.25fr)_repeat(3,minmax(0,1fr))]">
			<Step name={t("request")} first>
				<p>{t("asked", { when: when(approval.created_at) })}</p>
				{approval.plan_job_id ? (
					<Sub>
						<Link className="underline underline-offset-2" href={`/${orgSlug}/~/jobs/${approval.plan_job_id}`}>
							{t("planLink", { id: approval.plan_job_id.slice(0, 8) })}
						</Link>
					</Sub>
				) : null}
			</Step>
			<Step name={t("decision")}>{decision}</Step>
			<Step name={t("run")} failed={failed}>
				{runCell}
			</Step>
			<Step name={t("after")}>{after}</Step>
		</ol>
	);
}
