"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Transaction history (Billing page) — EVERY Stripe charge the org has (paid / failed / refunded),
// newest first, on the shared DataTable in server mode. Read-only. The read is
// `billing.transactions` over GET, one keyset page at a time through Stripe's own cursor
// (`starting_after`, mapped onto the console's opaque cursor — lib/queries/billing.ts), with the
// first page prefetched by the route (#6127). The shared footer (scroll sentinel + "Load more")
// fetches the next page. This used to read the newest 24 charges and page THOSE in the browser,
// ten at a time, so charge 25 and every one after it was silently unreachable (#7493).
//
// A refused read (no hosted billing, no permission) is its own state; a failed first page is the
// table's region error with a retry, never "No transactions yet"; a failed later page keeps the
// loaded rows and says so in the footer. No count: the console carries no list counts.

import type { ColumnDef } from "@tanstack/react-table";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { DataTable } from "@/components/data-table";
import { RegionRefusal, refusalOf } from "@/components/settings/billing/read-state";
import { ClockText } from "@/components/settings/usage/clock-text";
import { useAwaitingBrowserAnswer } from "@/lib/query/use-awaiting-browser-answer";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { orpc } from "@/lib/rpc/client";
import type { TransactionInfo } from "@/lib/rpc/procedures/billing";
import { formatDate, formatMoney } from "@repo/format";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { dateLocaleFor } from "@/i18n/locales";

// A transaction outcome is not one of the product statuses `statusTier()` knows — "paid" and
// "refunded" would both fall through to `idle` — so the tier is stated explicitly and the
// SHARED badge renders it. This replaces a file-local `StatusBadge` that collided by name
// with @repo/ui's and with the third one in settings/members/members-table.tsx.
// The label is `billingSettings.transactionStatus.<status>`, in the interface language.
const STATUS_TIER: Record<TransactionInfo["status"], StatusTier> = {
	paid: "active",
	pending: "pending",
	failed: "failed",
	refunded: "idle",
};

/** The grayscale pill for one transaction outcome, labelled in the interface language. */
function TransactionStatusBadge({ status }: { status: TransactionInfo["status"] }) {
	const t = useTranslations("billingSettings.transactionStatus");
	return <StatusBadge status={status} tier={STATUS_TIER[status]} label={t(status)} />;
}

/**
 * The ledger's columns, headed in the interface language. A charge's `description` and `method`
 * come from the payment provider and are shown as they are.
 */
function useTransactionColumns(): ColumnDef<TransactionInfo>[] {
	const t = useTranslations("billingSettings.transactions");
	const dateLocale = dateLocaleFor(useLocale());
	return useMemo<ColumnDef<TransactionInfo>[]>(
		() => [
			{
				accessorKey: "created",
				header: t("colDate"),
				cell: ({ row }) => (
					<ClockText
						className="font-mono text-xs text-muted-foreground"
						sizer="30 Sept 2026"
						text={() => formatDate(row.original.created, "date", undefined, dateLocale)}
					/>
				),
			},
			{
				accessorKey: "description",
				header: t("colDescription"),
				cell: ({ row }) => (
					<span className="text-foreground">{row.original.description}</span>
				),
			},
			{
				accessorKey: "method",
				header: t("colMethod"),
				enableSorting: false,
				cell: ({ row }) => (
					<span className="font-mono text-xs text-muted-foreground">
						{row.original.method ?? "—"}
					</span>
				),
			},
			{
				accessorKey: "status",
				header: t("colStatus"),
				cell: ({ row }) => <TransactionStatusBadge status={row.original.status} />,
			},
			{
				accessorKey: "amount",
				header: () => <div className="text-right">{t("colAmount")}</div>,
				cell: ({ row }) => (
					<div className="text-right font-mono text-foreground">
						{/* `amount` is ALREADY minor units (the Stripe charge amount), which is what
						    formatMoney takes — no /100 here, and no *100 either. */}
						{formatMoney(row.original.amount, row.original.currency.toUpperCase(), dateLocale)}
					</div>
				),
			},
		],
		[t, dateLocale],
	);
}

/** The ledger reads every charge from the first page on; the history has no filters to narrow it. */
const NO_FILTER = {};

/** The Transaction history section: every charge, paged, or its refused render. */
export function TransactionsTable() {
	const t = useTranslations("billingSettings.transactions");
	const columns = useTransactionColumns();
	const list = useKeysetList(orpc.billing.transactions, NO_FILTER);
	// A streamed read is shown only past hydration, and a streamed server error is asked once more
	// from the browser before it is shown (#7756); until then the table keeps its skeleton.
	const awaiting = useAwaitingBrowserAnswer({
		...list.query,
		isFetching: list.query.isFetching ?? false,
		errorUpdateCount: list.query.errorUpdateCount ?? 0,
	});
	const refusal = list.query.isError && !awaiting ? refusalOf(list.query.error) : null;
	const shown = awaiting ? { ...list, query: { ...list.query, isError: false, isLoading: true } } : list;

	return (
		// The page's tab names this list (Invoices / Payments), so it carries no second heading of the
		// same name; the region keeps it as its accessible name.
		<section aria-label={t("title")} className="mb-[18px]">
			{refusal ? (
				<RegionRefusal refusal={refusal} />
			) : (
				<DataTable columns={columns} keyset={shown} skeletonRows={4} emptyMessage={t("empty")} />
			)}
		</section>
	);
}
