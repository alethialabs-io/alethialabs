"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The History window (`open=history`, S8 + S9, MODALS.md), as the approved mockup draws it: "Show the
// chain as of" a date over a table of every successful apply that sealed a receipt, newest first,
// keyset-walked like every list. Each row says when it ran (the one in force says so), what it
// changed, who deployed it and whether an approval admitted it, and whether the receipt is signed;
// each opens its receipt in place (the window is replaced, with "‹ History" to come back, R7), and an
// earlier one shows the chain as it stood that day. Showing a date closes the window onto the page's
// as-of view (`at=`); "Back to today" clears it.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { useTranslations } from "next-intl";
import { useId } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { ListFooter } from "@/components/list/list-footer";
import { dayIn, isDay } from "@/lib/evidence/as-of";
import type { EvidenceApplyRow } from "@/lib/queries/evidence-history";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceHistory } from "@/lib/query/use-evidence-history";
import { useCountsText } from "../chain/chain-words";
import { EvidenceDialog, EvidenceDialogBody, EvidenceDialogFooter, EvidenceDialogHeader } from "./evidence-dialog";
import { FIELD_LABEL } from "./exception-parts";
import { receiptStatement } from "./receipt-dialog";
import { WindowEmpty, WindowError } from "./window-states";

/** The History window for `row`'s environment. */
export function HistoryDialog({
	row,
	scope,
	at,
	now,
	onAsOf,
	onClose,
	onOpenReceipt,
}: {
	row: EvidenceListRow;
	scope: string;
	/** The day the page shows the chain as of, if any (`at=`). */
	at: string | null;
	/** The page's clock (the list read's instant), for "today". */
	now: number;
	/** Shows the chain as of a day (closing this window), or back to today (null). */
	onAsOf: (day: string | null) => void;
	onClose: () => void;
	/** Opens one apply's receipt, replacing this window. */
	onOpenReceipt: (jobId: string) => void;
}) {
	const t = useTranslations("evidence.historyWindow");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const list = useEvidenceHistory(row.environmentId, true);
	const dateId = useId();
	const helpId = useId();
	const today = dayIn(now, zone);
	const form = useForm<{ day: string }>({
		resolver: zodResolver(z.object({ day: z.string().refine(isDay, t("dayRequired")) })),
		defaultValues: { day: at ?? "" },
	});
	const day = useWatch({ control: form.control, name: "day" });

	return (
		<EvidenceDialog size="lg" onClose={onClose}>
			<EvidenceDialogHeader provider={row.provider} title={t("title")} scope={t("scope", { scope })} />
			<EvidenceDialogBody className="space-y-5">
				<form noValidate className="space-y-1.5" onSubmit={form.handleSubmit((v) => onAsOf(v.day))}>
					<label htmlFor={dateId} className={FIELD_LABEL}>
						{t("asOfLabel")}
					</label>
					<div className="flex flex-wrap items-center gap-2">
						<Input id={dateId} type="date" className="w-44" max={today} aria-describedby={helpId} {...form.register("day")} />
						<Button type="submit" variant="outline" size="sm" disabled={!isDay(day)}>
							{t("showChain")}
						</Button>
						{at ? (
							<Button type="button" variant="ghost" size="sm" onClick={() => onAsOf(null)}>
								{t("backToToday")}
							</Button>
						) : null}
					</div>
					<p id={helpId} className="text-ui-xs text-text-tertiary">
						{t("asOfHelp")}
					</p>
				</form>

				{list.isPending ? (
					<div className="space-y-2" aria-busy="true" aria-label={t("loading")}>
						{[0, 1, 2].map((i) => (
							<Skeleton key={i} className="h-12 w-full rounded-md" />
						))}
					</div>
				) : list.query.isError && list.rows.length === 0 ? (
					<WindowError title={t("errorTitle")} description={t("errorDescription")} onRetry={() => list.query.refetch()} />
				) : list.rows.length === 0 ? (
					<WindowEmpty title={t("emptyTitle")} description={t("emptyDescription")} />
				) : (
					<div>
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>{t("col.applied")}</TableHead>
									<TableHead>{t("col.ran")}</TableHead>
									<TableHead>{t("col.by")}</TableHead>
									<TableHead>{t("col.receipt")}</TableHead>
									<TableHead>
										<span className="sr-only">{t("col.actions")}</span>
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{list.rows.map((apply, i) => (
									<ApplyRow
										key={apply.id}
										apply={apply}
										inForce={i === 0}
										locale={locale}
										zone={zone}
										onOpenReceipt={() => onOpenReceipt(apply.jobId)}
										onShowChain={() => onAsOf(dayIn(apply.at, zone))}
									/>
								))}
							</TableBody>
						</Table>
						<div className="mt-3">
							<ListFooter list={list} />
						</div>
					</div>
				)}
			</EvidenceDialogBody>
			<EvidenceDialogFooter>
				<Button variant="ghost" onClick={onClose}>
					{t("close")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}

/** One apply: when, what it changed, by whom and the approval, whether it is signed — and its receipt. */
function ApplyRow({
	apply,
	inForce,
	locale,
	zone,
	onOpenReceipt,
	onShowChain,
}: {
	apply: EvidenceApplyRow;
	inForce: boolean;
	locale: ReturnType<typeof useFormatLocale>;
	zone: string | undefined;
	onOpenReceipt: () => void;
	onShowChain: () => void;
}) {
	const t = useTranslations("evidence.historyWindow");
	const countsText = useCountsText();
	const statement = receiptStatement(apply.receipt, apply.signature);
	// An apply that went through on a sealed exception is "excepted", never "checks failed" (SPEC §2.4).
	const excepted = Boolean(apply.receipt.receipt.exception) && apply.verdict === "fail";
	const ran = apply.counts ? countsText(apply.counts) : excepted ? t("verdictExcepted") : t(`verdict.${apply.verdict}`);
	const approval = apply.approval
		? apply.approval.approvedBy
			? t("approvedBy", { name: apply.approval.approvedBy })
			: t("approvedSomeone")
		: t("noApproval");
	return (
		<TableRow data-list-item>
			<TableCell className="align-top">
				<span className="font-mono text-ui-sm text-text-primary">{formatRecentDate(apply.at, "datetime", undefined, zone, locale)}</span>
				{inForce ? <span className="mt-0.5 block text-ui-xs text-text-tertiary">{t("inForce")}</span> : null}
			</TableCell>
			<TableCell className="align-top text-ui-sm text-text-primary">
				{ran}
				{excepted && apply.counts ? <span className="mt-0.5 block text-ui-xs text-text-tertiary">{t("verdictExcepted")}</span> : null}
			</TableCell>
			<TableCell className="align-top text-ui-sm text-text-primary">
				{apply.by ?? t("removedAccount")}
				<span className="mt-0.5 block text-ui-xs text-text-tertiary">{approval}</span>
			</TableCell>
			<TableCell className="align-top text-ui-sm">
				{statement === "unsigned" ? (
					<StatusBadge status="unsigned" tier="idle" label={t("notSigned")} />
				) : statement === "altered" ? (
					<StatusBadge status="altered" tier="failed" label={t("altered")} />
				) : (
					<span className="text-text-secondary">{t("signed")}</span>
				)}
			</TableCell>
			<TableCell className="align-top text-right whitespace-nowrap">
				<Button variant="ghost" size="xs" onClick={onOpenReceipt}>
					{t("receipt")}
				</Button>
				{inForce ? null : (
					<Button variant="ghost" size="xs" onClick={onShowChain}>
						{t("showChain")}
					</Button>
				)}
			</TableCell>
		</TableRow>
	);
}
