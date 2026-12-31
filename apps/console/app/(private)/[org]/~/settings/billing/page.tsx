// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { CheckoutOutcomeNotice } from "@/components/billing/checkout-outcome-notice";
import { WithdrawalSection } from "@/components/billing/withdrawal-section";
import { BillingPanel } from "@/components/settings/billing/billing-panel";
import { RECENT_INVOICES_INPUT } from "@/components/settings/billing/invoices-filters";
import { readStartPro } from "@/app/server/actions/start-pro";
import { StartProDialog } from "@/components/billing/start-pro-dialog";
import { getQueryClient } from "@/lib/query/client";
import { StreamedHydrationBoundary } from "@/lib/query/streamed-hydration-boundary";
import { dehydrateStreamed } from "@/lib/query/streamed-reads";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("billingSettings.metadata");
	return pageMetadata({ title: t("billingTitle"), description: t("billingDescription") });
}

/**
 * Billing & subscription: current plan (with the AI tier as one row — the AI card, its meters and
 * spend limits live on the Usage page, #6133), payment methods, plan history, the newest invoices
 * and guest passes (#6127, ADR 0005 D1). Every charge is listed once, on the Invoices page's
 * Payments tab (org-settings design 2026-12-31, billing Δ7), so this route no longer reads them.
 *
 * Prefetches EXACTLY the reads the panel makes on first paint, in-process through the read router,
 * and hands the dehydrated cache to the client — the page used to render `<BillingPanel />` bare
 * and fetch all six reads from the browser in `useEffect`. The summary goes first because it
 * decides which sections exist: a self-managed instance or a person with no organization renders
 * one card; a member without the billing permission never reads the billing-admin sections (they
 * would only be refused); and cards, charges and invoices exist only once a Stripe customer does.
 *
 * Only the summary and the Enterprise standing are awaited (#7756): together they decide the plan
 * card's shape, so the browser's first render must see what the server saw. The other reads are STARTED with `void` and dehydrated while
 * still pending (`lib/query/client.ts` dehydrates pending queries), so each streams to the browser
 * and its section swaps its own skeleton for its answer when that read resolves; no section waits
 * on another, and `loading.tsx` covers only the summary read. A streamed read that fails reaches the
 * browser without its type, so it is never the section's final answer: the section asks once more
 * from the browser (`useAwaitingBrowserAnswer`) and renders that answer — a refusal stays a refusal.
 * The state goes out through `dehydrateStreamed` and `StreamedHydrationBoundary` (#8281): a read that
 * fails resolves to a marker in the RSC payload instead of rejecting there, so Next does not log an
 * expected, handled failure as an uncaught request error on every view.
 * See `lib/query/README.md`, "Streaming page sections".
 *
 * The consumer withdrawal section (#7221) follows the panel for a hosted org's billing admin — the
 * only viewer `getWithdrawalRight` answers — and renders nothing unless the org's order was a
 * consumer purchase.
 */
export default async function BillingPage({
	params,
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: Promise<{ start?: string; currency?: string }>;
}) {
	const [{ org }, search] = await Promise.all([params, searchParams]);
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	// The summary and the Enterprise standing are AWAITED, together: between them they decide which
	// plan card this is (granted Enterprise, the contract card, the plain one) and whether the
	// Enterprise card exists. Streaming the standing let the browser's first render draw a different
	// card from the server's — React #418 on every load of an org with an Enterprise answer.
	const [summary] = await Promise.all([
		queryClient.fetchQuery(rpc.billing.summary.queryOptions()).catch(() => null),
		queryClient.prefetchQuery(rpc.billing.enterprise.queryOptions()),
	]);
	if (summary?.hosted && summary.hasOrg) {
		const admin = summary.canManageBilling;
		const customer = admin && summary.canManage;
		// Started, not awaited: each read streams to its section (#7756).
		void queryClient.prefetchQuery(rpc.usage.ai.queryOptions());
		if (admin) void queryClient.prefetchQuery(rpc.billing.planHistory.queryOptions());
		// Whether Pro is on sale decides the foot of a card with no subscription (Δ2): Start Pro, or
		// the sentence saying when. Read for a billing admin whose org has no subscription.
		if (admin && !summary.subscribed) void queryClient.prefetchQuery(rpc.billing.salesOpen.queryOptions());
		// The cards: once a customer exists, or during a Stripe trial, where the card goes (Δ5).
		if (customer || (admin && summary.state === "trialing" && summary.provider !== "paddle")) {
			void queryClient.prefetchQuery(rpc.billing.paymentMethods.queryOptions());
		}
		if (customer) {
			void queryClient.prefetchQuery(
				rpc.billing.invoices.queryOptions({ input: RECENT_INVOICES_INPUT }),
			);
		}
	}
	// Start Pro (Δ2) opens the plan hand-off's own modal (first-run design 2026-12-29), here, over
	// this page: `?start=pro`. Read on the server so it opens with its prices; a failed read opens
	// nothing. Only for a billing admin on Hobby — the one card that offers it — and only while Pro is
	// on sale here (`billing.salesOpen`, the same answer the card's foot follows): while the paid launch
	// is held, a typed or old `?start=pro` link opens nothing rather than a purchase that would refuse.
	const startProAsked = search.start === "pro" && summary?.canManageBilling === true && summary.plan === "community";
	const salesOpen = startProAsked
		? await queryClient
				.fetchQuery(rpc.billing.salesOpen.queryOptions())
				.then((answer) => answer.open)
				.catch(() => false)
		: false;
	const startPro = startProAsked && salesOpen ? await readStartPro().catch(() => null) : null;

	const showWithdrawal = Boolean(summary?.hosted && summary.hasOrg && summary.canManageBilling);

	return (
		<StreamedHydrationBoundary state={dehydrateStreamed(queryClient)}>
			{/* `useSearchParams` needs a boundary; the notice draws nothing until it knows. */}
			<Suspense fallback={null}>
				<CheckoutOutcomeNotice />
			</Suspense>
			<BillingPanel />
			{showWithdrawal ? <WithdrawalSection /> : null}
			{startPro ? (
				<StartProDialog
					view={startPro}
					orgSlug={org}
					shownCurrency={search.currency?.trim() || null}
					closeHref={`/${org}/~/settings/billing`}
					// The organization is the page's: no chooser, and Pay now prices today's paid seats.
					knownOrg={{ seats: summary?.seatHolders.total ?? 1 }}
				/>
			) : null}
		</StreamedHydrationBoundary>
	);
}
