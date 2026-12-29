"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The History window (`open=history`, S8, MODALS.md): every successful apply of the environment that
// sealed a receipt, newest first, keyset-walked like every list. The apply in force is first and says
// so. Each row says when it ran, who deployed it, whether an approval admitted it, and whether its
// receipt's signature matches — and opens that receipt in place (the window is replaced, with
// "‹ History" to come back, R7). The "As of" date bar joins when the as-of reads ship (S9).

import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Skeleton } from "@repo/ui/skeleton";
import { useTranslations } from "next-intl";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { ListFooter } from "@/components/list/list-footer";
import type { EvidenceApplyRow } from "@/lib/queries/evidence-history";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceHistory } from "@/lib/query/use-evidence-history";
import { EvidenceDialog, EvidenceDialogBody, EvidenceDialogHeader } from "./evidence-dialog";
import { receiptStatement } from "./receipt-dialog";
import { WindowEmpty, WindowError } from "./window-states";

/** The History window for `row`'s environment. */
export function HistoryDialog({
	row,
	scope,
	onClose,
	onOpenReceipt,
}: {
	row: EvidenceListRow;
	scope: string;
	onClose: () => void;
	/** Opens one apply's receipt, replacing this window. */
	onOpenReceipt: (jobId: string) => void;
}) {
	const t = useTranslations("evidence.historyWindow");
	const locale = useFormatLocale();
	const list = useEvidenceHistory(row.environmentId, true);

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader provider={row.provider} title={t("title")} scope={scope} />
			<EvidenceDialogBody>
				{list.isPending ? (
					<div className="space-y-2" aria-busy="true" aria-label={t("loading")}>
						{[0, 1, 2].map((i) => (
							<Skeleton key={i} className="h-[60px] w-full rounded-md" />
						))}
					</div>
				) : list.query.isError && list.rows.length === 0 ? (
					<WindowError title={t("errorTitle")} description={t("errorDescription")} onRetry={() => list.query.refetch()} />
				) : list.rows.length === 0 ? (
					<WindowEmpty title={t("emptyTitle")} description={t("emptyDescription")} />
				) : (
					<div>
						<ul className="divide-y divide-border rounded-md border border-border">
							{list.rows.map((apply, i) => (
								<ApplyRow
									key={apply.id}
									apply={apply}
									inForce={i === 0}
									locale={locale}
									onOpenReceipt={() => onOpenReceipt(apply.jobId)}
								/>
							))}
						</ul>
						<div className="mt-3">
							<ListFooter list={list} />
						</div>
					</div>
				)}
			</EvidenceDialogBody>
		</EvidenceDialog>
	);
}

/** One apply: when, what ran, by whom, the approval, the signature — and its receipt. */
function ApplyRow({
	apply,
	inForce,
	locale,
	onOpenReceipt,
}: {
	apply: EvidenceApplyRow;
	inForce: boolean;
	locale: ReturnType<typeof useFormatLocale>;
	onOpenReceipt: () => void;
}) {
	const t = useTranslations("evidence.historyWindow");
	const zone = useDisplayZone();
	const statement = receiptStatement(apply.receipt, apply.signature);
	const approval = apply.approval
		? apply.approval.approvedBy
			? t("approvedBy", { name: apply.approval.approvedBy })
			: t("approvedSomeone")
		: t("noApproval");
	const signed =
		statement === "unsigned" ? t("notSigned") : statement === "altered" ? t("altered") : t("signedMatches");
	return (
		<li data-list-item className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
			<div className="min-w-0 flex-1">
				<p className="text-ui-md text-text-primary">
					{formatRecentDate(apply.at, "datetime", undefined, zone, locale)}
					{/* The mockup says it as a quiet word beside the date, not a pill. */}
					{inForce ? <span className="ml-2 text-ui-sm text-text-tertiary">{t("inForce")}</span> : null}
				</p>
				<p className="mt-0.5 text-ui-sm text-text-secondary">
					{[apply.by ? t("deployedBy", { name: apply.by }) : t("deployedSomeone"), approval, t(`verdict.${apply.verdict}`), signed].join(" · ")}
				</p>
			</div>
			<Button variant="outline" size="sm" onClick={onOpenReceipt}>
				{t("receipt")}
			</Button>
		</li>
	);
}
