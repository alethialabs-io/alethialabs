"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FOUR-STEP OUTCOME (approvals final design 2026-12-26 §1, from direction C): a decided request in
// the pane reads Request → Decision → Run → After, four cells (2 × 2 below `xl`). Every fact is read
// from rows that exist — the request, its decision, the job that used it (status, times, first error
// line) and that job's signed receipt — through `approvals.get`, never inferred.

import { formatDate, formatDuration } from "@repo/format";
import { cn } from "@repo/ui/utils";
import { Check, CircleX, FileCheck2, Minus } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import { personInSentence } from "./approval-person";
import { useDisplayZone } from "@/components/time/relative-time";

/** One cell: a small uppercase step name, a first line, and what backs it. */
function Step({ name, children, failed = false }: { name: string; children: ReactNode; failed?: boolean }) {
	return (
		<li className={cn("min-w-0 space-y-1 border-border p-4 [&:not(:first-child)]:border-t xl:[&:not(:first-child)]:border-t-0 xl:[&:not(:first-child)]:border-l", failed && "bg-surface-sunken")}>
			<p className="font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">{name}</p>
			<div className="space-y-0.5 text-ui-md text-text-primary">{children}</div>
		</li>
	);
}

/** A secondary line inside a cell. */
function Sub({ children }: { children: ReactNode }) {
	return <p className="text-ui-sm text-text-secondary">{children}</p>;
}

/** The four-step strip for a plan approval that no longer waits. */
export function ApprovalOutcome({ approval, orgSlug, viewerId }: { approval: ApprovalDetail; orgSlug: string; viewerId: string | null }) {
	const t = useTranslations("approvals.strip");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const when = (iso: string | null) => formatDate(iso, "datetime", zone, locale);
	const approver = personInSentence({ userId: approval.approver_user_id, name: approval.approver_name }, viewerId, { you: t("you"), fallback: t("aTeammate") });
	const run = approval.outcome;
	const ran = run !== null;
	const failed = run?.job_status === "FAILED";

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
			{run.job_completed_at ? <Sub>{when(run.job_completed_at)}</Sub> : null}
		</>
	) : (
		<p className="flex items-center gap-1.5 text-text-secondary">
			<Minus aria-hidden className="size-3.5" />
			{approval.status === "approved" ? t("notUsedYet") : t("nothingRan")}
		</p>
	);

	const after = failed ? (
		<>
			<p>{t("failedAfter")}</p>
			{run.job_error ? <Sub>{run.job_error}</Sub> : null}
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
		<p className="text-text-secondary">{ran ? t("noReceipt") : t("nothingToRecord")}</p>
	);

	return (
		<ol aria-label={t("label")} data-slot="approval-outcome" className="grid overflow-hidden rounded-md border xl:grid-cols-4">
			<Step name={t("request")}>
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
