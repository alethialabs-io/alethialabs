"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Invoices table (Billing) — a presentational DataTable of the org's mirrored invoices with
// number, date (paid, or issued for an unpaid Paddle invoice), billing period, status, total, and per-row actions (Preview + a
// download of our stored фактура PDF). Read-only; the parent owns the data + the preview dialog.
// Server mode only (lib/query/README.md → "Paging", #7493): the Invoices page renders these columns
// over its keyset list, and the preview over the five rows it holds; neither pages in the browser.
// The PDF/download hrefs are built from the org slug (route segment `[org]`).
//
// The Invoice column says what the row's document is (`InvoiceInfo.document`): the фактура's number
// once issued; "Being issued" only while one is actually on its way (EA-7c, #7341); "No document" for
// a paid row none will come for; "Not paid" for the failed charge Stripe still holds open. Only an
// issued row offers a download: Stripe's hosted invoice and Stripe's PDF are never the customer's
// invoice, so there is nothing to link to until ours exists.

import type { ColumnDef } from "@tanstack/react-table";
import { Download, Eye } from "lucide-react";
import { useParams } from "next/navigation";
import { useMemo } from "react";
import { useLocale, useTranslations } from "next-intl";
import { DataTable } from "@/components/data-table";
import { ClockText } from "@/components/settings/usage/clock-text";
import type { KeysetList } from "@/lib/query/use-keyset-list";
import type { InvoiceInfo } from "@/lib/rpc/procedures/billing";
import { type DateLocale, formatDate, formatMoney } from "@repo/format";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { dateLocaleFor } from "@/i18n/locales";

// An invoice status is not one of the product statuses `statusTier()` knows — "paid",
// "refunded" and "void" would all fall through to `idle` — so the tier is stated here and
// the SHARED badge renders it, in place of the file-local pill this used to hand-roll.
// `open` and `overdue` are a Paddle invoice's unpaid states (lib/billing/invoice-status.ts).
// The label is `billingSettings.invoiceStatus.<status>`, in the interface language.
const INVOICE_STATUS_TIER: Record<InvoiceInfo["status"], StatusTier> = {
	open: "pending",
	overdue: "failed",
	paid: "active",
	refunded: "pending",
	void: "failed",
};

/** The Invoice column's words for a row with no number to show, by its document state. */
const DOCUMENT_LABEL = {
	being_issued: "beingIssued",
	none: "noDocument",
	unpaid: "unpaid",
} as const satisfies Record<Exclude<InvoiceInfo["document"], "issued">, string>;

/** A grayscale status pill for an invoice, labelled in the interface language. */
export function InvoiceStatusBadge({ status }: { status: InvoiceInfo["status"] }) {
	const t = useTranslations("billingSettings.invoiceStatus");
	return <StatusBadge status={status} tier={INVOICE_STATUS_TIER[status]} label={t(status)} />;
}

/**
 * The billing period an invoice covers ("1 Jun 2026 – 1 Jul 2026"), falling back to the
 * paid month when the period isn't known. Both halves render through the shared
 * `formatDate`, so the period can no longer disagree with the "Paid" column beside it.
 *
 * A period that does not run forwards (start not before end) is not known either. A subscription's
 * first Stripe invoice carries an empty usage window as its own period, and rows mirrored before the
 * mirror read the service period off the lines (`servicePeriodOf`) hold it — they read
 * "2 Dec 2026 – 2 Dec 2026" beside a фактура billing 02.12.2026 – 02.01.2027.
 *
 * `dateLocale` is the date language (`dateLocaleFor(locale)`); omitted, it is `@repo/format`'s
 * default (English).
 */
export function formatBillingPeriod(invoice: InvoiceInfo, dateLocale?: DateLocale): string {
	if (
		invoice.periodStart &&
		invoice.periodEnd &&
		Date.parse(invoice.periodStart) < Date.parse(invoice.periodEnd)
	) {
		return `${formatDate(invoice.periodStart, "date", undefined, dateLocale)} – ${formatDate(invoice.periodEnd, "date", undefined, dateLocale)}`;
	}
	return formatDate(invoice.paidAt, "month", undefined, dateLocale);
}

/** Builds the inline-preview / download href for an invoice's PDF route. */
export function invoicePdfHref(org: string, id: string, download = false): string {
	const base = `/${org}/~/settings/billing/invoices/${id}/pdf`;
	return download ? `${base}?download=1` : base;
}

/**
 * The rows a caller holds WHOLE, as a finished list: every row shown, no further page, nothing
 * loading or failed (the caller renders those states itself before it has rows). The Billing page's
 * five-row preview is the one such caller — its "View all invoices" link, not a footer, is the way
 * to the rest. A table never pages these rows in the browser.
 */
function wholeList(rows: InvoiceInfo[]): KeysetList<InvoiceInfo> {
	return {
		rows,
		facets: null,
		universeEmpty: null,
		query: { isLoading: false, isError: false, data: rows, error: null, refetch: () => undefined },
		isPending: false,
		isPlaceholderData: false,
		hasMore: false,
		loadingMore: false,
		loadMoreFailed: false,
		loadMore: () => undefined,
	};
}

/**
 * The invoices columns: number, date, billing period, status, total, and per-row actions.
 * `onPreview` opens the preview dialog. Shared by the Invoices page (which renders them in its own
 * server-mode `DataTable` over a keyset list) and {@link InvoicesTable} (the preview).
 */
export function useInvoiceColumns(onPreview: (row: InvoiceInfo) => void): ColumnDef<InvoiceInfo>[] {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("billingSettings.invoices");
	const dateLocale = dateLocaleFor(useLocale());

	return useMemo<ColumnDef<InvoiceInfo>[]>(
		() => [
			{
				accessorKey: "number",
				header: t("colInvoice"),
				cell: ({ row }) =>
					row.original.document === "issued" ? (
						<span className="font-mono text-xs text-foreground">
							{row.original.number ?? "—"}
						</span>
					) : (
						<span className="text-xs text-muted-foreground">{t(DOCUMENT_LABEL[row.original.document])}</span>
					),
			},
			{
				accessorKey: "paidAt",
				// "Date", not "Paid": an open or overdue Paddle invoice lists the day it was issued.
				header: t("colDate"),
				cell: ({ row }) => (
					// A date in the VIEWER's zone, rendered after hydration (this table is
					// server-rendered with its rows since #6127 — see ClockText).
					<ClockText
						className="font-mono text-xs text-muted-foreground"
						sizer="30 Sept 2026"
						text={() => formatDate(row.original.paidAt, "date", undefined, dateLocale)}
					/>
				),
			},
			{
				id: "period",
				header: t("colPeriod"),
				enableSorting: false,
				cell: ({ row }) => (
					<ClockText
						className="font-mono text-xs text-muted-foreground"
						sizer="30 Sept 2026 – 30 Sept 2026"
						text={() => formatBillingPeriod(row.original, dateLocale)}
					/>
				),
			},
			{
				accessorKey: "status",
				header: t("colStatus"),
				cell: ({ row }) => <InvoiceStatusBadge status={row.original.status} />,
			},
			{
				accessorKey: "total",
				header: () => <div className="text-right">{t("colTotal")}</div>,
				cell: ({ row }) => (
					<div className="text-right font-mono text-foreground">
						{/* `total` is ALREADY minor units ("Total in the smallest currency unit"),
						    which is what formatMoney takes — no conversion. */}
						{formatMoney(row.original.total, row.original.currency.toUpperCase(), dateLocale)}
					</div>
				),
			},
			{
				id: "actions",
				header: () => <div className="text-right">{t("colActions")}</div>,
				enableSorting: false,
				cell: ({ row }) => (
					<div className="flex items-center justify-end gap-3">
						<button
							type="button"
							className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
							onClick={(e) => {
								e.stopPropagation();
								onPreview(row.original);
							}}
						>
							<Eye size={12} />
							{t("preview")}
						</button>
						{row.original.document === "issued" && (
							<a
								className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline"
								href={invoicePdfHref(org, row.original.id, true)}
								onClick={(e) => e.stopPropagation()}
							>
								<Download size={12} />
								{t("pdf")}
							</a>
						)}
					</div>
				),
			},
		],
		[org, onPreview, t, dateLocale],
	);
}

/**
 * The Billing page's five-row invoice preview — presentational. `rows` are held whole by the
 * parent (one read, first page only, with a link to the full list), `onPreview` opens the preview
 * dialog (also triggered by a row click). Server mode over a finished list: no browser paging.
 */
export function InvoicesTable({
	rows,
	onPreview,
	emptyMessage,
}: {
	rows: InvoiceInfo[];
	onPreview: (row: InvoiceInfo) => void;
	/** Empty-state row text (unified empty table). */
	emptyMessage?: string;
}) {
	const columns = useInvoiceColumns(onPreview);
	const keyset = useMemo(() => wholeList(rows), [rows]);
	return <DataTable columns={columns} keyset={keyset} onRowClick={onPreview} emptyMessage={emptyMessage} />;
}
