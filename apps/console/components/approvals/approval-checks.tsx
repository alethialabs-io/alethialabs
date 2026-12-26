"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FULL REVIEW'S CHECKS TAB (approvals final design 2026-12-26 §3): each verification control the
// plan was checked against — its plain name first and its id second, its status in words, and a
// warning or failure spelled out under its row — then the cost, then "Your rules": the organization's
// rules that apply to this request. Read from the plan job (`verify_result`, already in the payload),
// so it needs no new server read. Rows are a list, not a grid (§8).

import { formatMonthlyRate } from "@repo/format";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ApprovalSheet } from "@/lib/rpc/procedures/approvals";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import type { VerifyControlResult, VerifyStatus } from "@/types/jsonb.types";
import { planFactsOf } from "./approval-sections";
import { requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";

/** A control status's tier: failed is the one filled mark, a warning a caution ring. */
const STATUS_TIER: Record<VerifyStatus, StatusTier> = { pass: "active", warn: "caution", fail: "failed", not_evaluable: "idle" };

/** Worst first, so what needs reading is on top. */
const STATUS_ORDER: Record<VerifyStatus, number> = { fail: 0, warn: 1, not_evaluable: 2, pass: 3 };

/** The Checks tab of the full review. */
export function ApprovalChecks({ sheet }: { sheet: ApprovalSheet }) {
	const t = useTranslations("approvals.review");
	const { approval } = sheet;
	const planJobId = approval.plan_job_id;
	const plan = useQuery({
		...orpc.jobs.planResult.queryOptions({ input: { id: planJobId ?? "" } }),
		enabled: planJobId !== null,
		retry: retryUnlessRefused,
	});
	const meta = plan.data?.execution_metadata;
	const report = meta?.verify_result ?? null;
	const facts = plan.data ? planFactsOf(meta) : null;
	const controls = report ? [...report.controls].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]) : [];

	return (
		<div className="space-y-6">
			<section aria-label={t("controlsTitle")} className="space-y-2">
				<SectionHeading level={3} title={t("controlsTitle")} description={report ? t(`verdict.${report.verdict}`) : undefined} />
				{planJobId !== null && plan.isPending ? (
					<Skeleton className="h-32 w-full" />
				) : controls.length === 0 ? (
					<p className="text-ui-md text-text-secondary">{plan.isError ? t("checksFailed") : t("notChecked")}</p>
				) : (
					<ul aria-label={t("controlsTitle")} className="divide-y divide-border rounded-md border">
						{controls.map((c) => (
							<ControlRow key={c.id} control={c} />
						))}
					</ul>
				)}
			</section>
			{approval.operation === "deploy" ? (
				<section aria-label={t("costTitle")} className="space-y-2">
					<SectionHeading level={3} title={t("costTitle")} />
					<p className="text-ui-md text-text-primary">
						{facts?.monthly != null ? (
							<>
								<span className="font-mono">{formatMonthlyRate(facts.monthly, "exact", facts.currency)}</span>{" "}
								<span className="text-text-secondary">{t("costAfter")}</span>
							</>
						) : (
							<span className="text-text-secondary">{t("noEstimate")}</span>
						)}
					</p>
				</section>
			) : null}
			<YourRules sheet={sheet} />
		</div>
	);
}

/** One control: plain name, id, status in words; a warning or failure spelled out. */
function ControlRow({ control }: { control: VerifyControlResult }) {
	const t = useTranslations("approvals.review");
	const findings = control.status === "fail" || control.status === "warn" ? (control.findings ?? []) : [];
	return (
		<li className="space-y-1 px-3 py-2" data-control-status={control.status}>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<p className="min-w-0 text-ui-md text-text-primary">
					{control.title} <span className="font-mono text-ui-xs text-text-secondary">{control.id}</span>
				</p>
				<StatusBadge status={control.status} tier={STATUS_TIER[control.status]} label={t(`controlStatus.${control.status}`)} />
			</div>
			{findings.length ? (
				<ul className="space-y-0.5 text-ui-sm text-text-secondary">
					{findings.map((f) => (
						<li key={`${f.address}:${f.message}`}>
							<span className="font-mono text-text-primary">{f.address}</span> {f.message}
						</li>
					))}
				</ul>
			) : null}
			{control.status === "not_evaluable" && control.coverage ? <p className="text-ui-sm text-text-secondary">{control.coverage}</p> : null}
		</li>
	);
}

/** The organization's rules that apply to this request, in plain words. */
function YourRules({ sheet }: { sheet: ApprovalSheet }) {
	const t = useTranslations("approvals.review");
	const words = useApprovalWords();
	const { approval } = sheet;
	const via = requesterName(approval, words);
	const rules = [
		t("rules.needsPerson", { via }),
		...(sheet.reviewKind === "second_person" || sheet.approveBlock?.reason === "self_approval" ? [t("rules.secondPerson")] : []),
		...(sheet.reviewKind ? [t(`rules.fullReview.${sheet.reviewKind}`)] : []),
		...(sheet.approveBlock && sheet.approveBlock.reason !== "self_approval" ? [t(`rules.block.${sheet.approveBlock.reason}`, { via })] : []),
	];
	return (
		<section aria-label={t("rulesTitle")} className="space-y-2">
			<SectionHeading level={3} title={t("rulesTitle")} />
			<ul className="list-disc space-y-1 pl-5 text-ui-md text-text-secondary">
				{rules.map((r) => (
					<li key={r}>{r}</li>
				))}
			</ul>
		</section>
	);
}
