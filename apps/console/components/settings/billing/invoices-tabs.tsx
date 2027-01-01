"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Invoices page's two tabs (org-settings design 2026-12-31, billing Δ7): Invoices — the keyset
// list with its Status and Date range facets, unchanged — and Payments — every charge, failed and
// refunded ones included, which used to be the Billing page's "Transaction history" and listed each
// paid charge a second time beside its invoice. One list per kind of record.
//
// The tab is in the address (`?tab=payments`), so a link to the payments is a link, and the route
// prefetches the first page of whichever tab the address names. The invoice filters keep their own
// parameters; switching tab leaves them where they were.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/tabs";
import { type InvoicesTab, invoicesTabOf } from "./invoices-filters";
import { InvoicesPanel } from "./invoices-panel";
import { TransactionsTable } from "./transactions-table";

/** The Invoices page body: the tab bar, then the chosen list. */
export function InvoicesTabs() {
	const t = useTranslations("billingSettings.invoicesTabs");
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const tab = invoicesTabOf(searchParams.get("tab"));

	/** Moves to a tab by rewriting `tab` alone in the address. */
	function choose(next: InvoicesTab) {
		const params = new URLSearchParams(searchParams.toString());
		if (next === "payments") params.set("tab", "payments");
		else params.delete("tab");
		const query = params.toString();
		router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
	}

	return (
		<Tabs value={tab} onValueChange={(next) => choose(invoicesTabOf(String(next)))}>
			<TabsList>
				<TabsTrigger value="invoices">{t("invoices")}</TabsTrigger>
				<TabsTrigger value="payments">{t("payments")}</TabsTrigger>
			</TabsList>
			<TabsContent value="invoices" className="mt-4">
				{tab === "invoices" ? <InvoicesPanel /> : null}
			</TabsContent>
			<TabsContent value="payments" className="mt-4">
				{tab === "payments" ? <TransactionsTable /> : null}
			</TabsContent>
		</Tabs>
	);
}
