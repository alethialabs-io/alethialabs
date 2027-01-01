"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Invoice preview dialog — the detail view for a single mirrored invoice: header metadata
// (фактура number, status, paid date, billing period, description, total) over an embedded
// preview of our stored фактура PDF (inline `pdf` route in an iframe), with its download in the
// footer. Presentational — the parent owns the open state + which invoice is selected.
//
// Until the фактура is issued the dialog says "Your invoice is being issued" and offers no
// document (EA-7c, #7341). It used to link out to Stripe's hosted receipt; that page is not the
// customer's invoice of record (lib/billing/invoices.ts), so it is not offered here at all, not
// even as a fallback beside the PDF.

import { Download, FileClock } from "lucide-react";
import { useParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { InvoiceInfo } from "@/lib/rpc/procedures/billing";
import { formatDate, formatMoney } from "@repo/format";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { EmptyState } from "@repo/ui/empty";
import { dateLocaleFor } from "@/i18n/locales";
import {
	formatBillingPeriod,
	InvoiceStatusBadge,
	invoicePdfHref,
} from "./invoices-table";

/** The preview's words for an invoice with no document to show, by its document state. */
const PREVIEW_COPY = {
	being_issued: { title: "issuingTitle", description: "issuingDescription" },
	none: { title: "noDocumentTitle", description: "noDocumentDescription" },
	unpaid: { title: "unpaidTitle", description: "unpaidDescription" },
} as const satisfies Record<
	Exclude<InvoiceInfo["document"], "issued">,
	{ title: string; description: string }
>;
/** A labeled metadata row for the invoice detail grid. */
function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex items-baseline justify-between gap-4 py-1.5">
			<span className="vx-label text-text-tertiary">
				{label}
			</span>
			<span className="min-w-0 truncate text-right text-ui-md text-text-secondary">
				{children}
			</span>
		</div>
	);
}

/**
 * The invoice preview dialog. Renders nothing meaningful until an `invoice` is selected; embeds
 * and offers the download of our stored фактура PDF once it is issued, and says the invoice is
 * being issued until then.
 */
export function InvoicePreviewDialog({
	invoice,
	open,
	onOpenChange,
}: {
	invoice: InvoiceInfo | null;
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("billingSettings.invoicePreview");
	const dateLocale = dateLocaleFor(useLocale());

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-2xl">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2.5 font-mono text-sm">
						{invoice?.number ?? t("fallbackTitle")}
						{invoice && <InvoiceStatusBadge status={invoice.status} />}
					</DialogTitle>
					<DialogDescription>
						{invoice?.description ?? t("fallbackDescription")}
					</DialogDescription>
				</DialogHeader>

				{invoice && (
					<>
						<div className="rounded-md border border-border bg-surface-sunken px-4 py-2">
							<DetailRow label={invoice.document === "unpaid" ? t("failedOn") : t("paid")}>
								{formatDate(invoice.paidAt, "date", undefined, dateLocale)}
							</DetailRow>
							<DetailRow label={t("period")}>
								{formatBillingPeriod(invoice, dateLocale)}
							</DetailRow>
							<DetailRow label={t("total")}>
								<span className="font-mono text-text-primary">
									{/* `total` is ALREADY minor units — formatMoney takes cents. */}
									{formatMoney(invoice.total, invoice.currency.toUpperCase(), dateLocale)}
								</span>
							</DetailRow>
						</div>

						{invoice.document === "issued" ? (
							<>
								<iframe
									title={t("frameTitle", { number: invoice.number ?? invoice.id })}
									src={invoicePdfHref(org, invoice.id)}
									className="h-[60vh] w-full rounded-md border border-border bg-surface"
								/>
								<DialogFooter>
									<Button
										size="sm"
										nativeButton={false}
										render={<a href={invoicePdfHref(org, invoice.id, true)} />}
									>
										<Download size={14} />
										{t("download")}
									</Button>
								</DialogFooter>
							</>
						) : (
							<EmptyState
								className="rounded-md border border-border"
								icon={<FileClock />}
								title={t(PREVIEW_COPY[invoice.document].title)}
								description={t(PREVIEW_COPY[invoice.document].description)}
							/>
						)}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
