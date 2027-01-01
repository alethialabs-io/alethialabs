// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import {
	DEFAULT_INVOICE_FILTERS,
	invoicesTabOf,
	normalizeInvoiceQuery,
} from "@/components/settings/billing/invoices-filters";
import { InvoicesTabs } from "@/components/settings/billing/invoices-tabs";
import { getQueryClient } from "@/lib/query/client";
import { globalHref } from "@/lib/routing";
import { filterStateFromUrl, paramReader } from "@/lib/query/filter-url-codec";
import type { InvoiceListParams } from "@/lib/rpc/inputs/invoices";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("billingSettings.metadata");
	return pageMetadata({ title: t("invoicesTitle"), description: t("invoicesDescription") });
}

/**
 * Invoices — the dedicated, filterable history of the org's paid invoices (#6127, ADR 0005 D1), and
 * since the org-settings design of 2026-12-31 (billing Δ7) its Payments tab: every charge, failed and
 * refunded ones included, which used to be the Billing page's Transaction history.
 *
 * Prefetches the first PAGE of what the address's tab reads on first paint, in-process through the
 * read router, under the same infinite keys `useKeysetList` builds (#7493). Invoices: the unfiltered
 * walk (the rows before the URL's filters are read into the store) and the URL's FILTERED walk —
 * built by the same codec and the same normaliser the panel uses, so both keys are the browser's;
 * each first page carries the status facets. Payments: the ledger's first page. `loading.tsx`
 * covers the prefetch window.
 */
export default async function InvoicesPage({
	params,
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { org } = await params;
	const t = await getTranslations("billingSettings.invoices");
	const search = await searchParams;
	const tab = invoicesTabOf(search.tab);
	const filtered = normalizeInvoiceQuery(filterStateFromUrl(paramReader(search), DEFAULT_INVOICE_FILTERS));
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	/** The first page of one filter's walk, under the infinite key `useKeysetList` reads. */
	const firstPage = (filter: InvoiceListParams) =>
		queryClient.prefetchInfiniteQuery(
			rpc.billing.invoices.infiniteOptions({
				input: (cursor: string | null) => (cursor === null ? filter : { ...filter, cursor }),
				initialPageParam: null,
				getNextPageParam: (last) => last.nextCursor,
			}),
		);
	if (tab === "payments") {
		// The ledger's FIRST page, under the infinite key `useKeysetList` reads (#7493).
		await queryClient.prefetchInfiniteQuery(
			rpc.billing.transactions.infiniteOptions({
				input: (cursor: string | null) => (cursor === null ? {} : { cursor }),
				initialPageParam: null,
				getNextPageParam: (last) => last.nextCursor,
			}),
		);
	} else {
		await Promise.all([firstPage({}), firstPage(filtered)]);
	}

	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<div>
				{/* The org's Billing page by name, not `../`: from `…/settings/billing/invoices` (no
				    trailing slash) a relative `../` resolves to `…/settings/`, which redirects to General
				    (CON-L3, R6 F-02). */}
				<Link
					href={globalHref(org, "settings/billing")}
					className="mb-4 inline-flex items-center font-mono text-ui-xs text-text-tertiary transition-colors hover:text-text-primary"
				>
					{t("backToBilling")}
				</Link>
				<InvoicesTabs />
			</div>
		</HydrationBoundary>
	);
}
