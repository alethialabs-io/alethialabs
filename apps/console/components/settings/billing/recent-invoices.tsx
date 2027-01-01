"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Recent invoices — the compact invoice list on the main Billing panel. Shows the three most
// recent mirrored invoices (reusing the shared InvoicesTable + preview dialog) under an
// Invoices section whose action links to the full invoices page (org-settings design 2026-12-31,
// billing Δ7). The link is always there: that page's Payments tab is where every charge is —
// failed and refunded ones included — so an org with a failed charge and no invoice yet still has
// the way to it.
//
// The read is the FIRST PAGE of `billing.invoices` with `RECENT_INVOICES_INPUT` (a page of three),
// over GET, prefetched by the route (#6127). A preview, not a list: it never pages, and its link is
// the way to the rest (#7493). A failed read is an error with a retry: it used to be set to `[]` and rendered as
// "No invoices yet", a statement about the account made on the strength of a failed request.

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal, refusalOf, retryUnlessRefused } from "@/components/settings/billing/read-state";
import { SettingsSection } from "@/components/settings/settings-ui";
import { DataTableSkeleton } from "@/components/skeletons/data-table-skeleton";
import { useAwaitingBrowserAnswer } from "@/lib/query/use-awaiting-browser-answer";
import { orpc } from "@/lib/rpc/client";
import type { InvoiceInfo } from "@/lib/rpc/procedures/billing";
import { InvoicePreviewDialog } from "./invoice-preview-dialog";
import { RECENT_INVOICES_INPUT } from "./invoices-filters";
import { InvoicesTable } from "./invoices-table";

/** The Invoices section of the Billing page: the newest three, and a link to all of them. */
export function RecentInvoices() {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("billingSettings.invoices");
	const rows = useQuery(
		orpc.billing.invoices.queryOptions({
			input: RECENT_INVOICES_INPUT,
			retry: retryUnlessRefused,
			select: (page) => page.rows,
		}),
	);
	// A streamed read is shown only past hydration, and a streamed server error is asked once more
	// from the browser before it is shown (#7756).
	const awaiting = useAwaitingBrowserAnswer(rows);
	const invoices = awaiting ? undefined : rows.data;
	const failed = rows.isError && !awaiting;
	const refusal = failed ? refusalOf(rows.error) : null;

	// The preview dialog (open state + selected invoice).
	const [selected, setSelected] = useState<InvoiceInfo | null>(null);
	const [previewOpen, setPreviewOpen] = useState(false);

	/** Open the preview dialog for a row. */
	function openPreview(row: InvoiceInfo) {
		setSelected(row);
		setPreviewOpen(true);
	}

	const viewAll = (
		<Link
			href={`/${org}/~/settings/billing/invoices`}
			className="font-mono text-ui-xs text-text-tertiary transition-colors hover:text-text-primary"
		>
			{t("viewAll")}
		</Link>
	);

	return (
		<SettingsSection title={t("title")} action={viewAll}>
			{invoices !== undefined ? (
				<InvoicesTable
					rows={invoices}
					onPreview={openPreview}
					emptyMessage={t("recentEmpty")}
				/>
			) : refusal ? (
				<RegionRefusal refusal={refusal} />
			) : failed ? (
				<RegionError
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => void rows.refetch()}
				/>
			) : (
				<DataTableSkeleton columns={6} rows={3} />
			)}

			<InvoicePreviewDialog
				invoice={selected}
				open={previewOpen}
				onOpenChange={setPreviewOpen}
			/>
		</SettingsSection>
	);
}
