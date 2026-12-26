// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { dehydrate, HydrationBoundary, type Query } from "@tanstack/react-query";
import { Suspense } from "react";
import { AlertsPage } from "@/components/alerts/alerts-page";
import { alertsQueriesFromUrl, type NormalizedOpenQuery } from "@/components/alerts/alerts-query";
import { AlertsSkeleton } from "@/components/alerts/alerts-skeleton";
import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { currentActor } from "@/lib/authz/guard";
import { readPlanLapse } from "@/lib/gifts/lapse";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { serverOrpc } from "@/lib/rpc/server";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("alerts.metadata");
	return pageMetadata({ title: t("title"), description: t("description") });
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Alerts route (#6125, ADR 0005 — the jobs slice's shape).
 *
 * THE GATES ARE DECIDED HERE, ON THE SERVER, before anything that looks like the hub renders. A
 * member without `view_alerts` gets the no-access notice; an org whose plan does not include
 * alerting gets the upsell — and neither is shown a skeleton of a hub first, nor has any read
 * prefetched for it (F021). Both answers are the ADDRESSED org's: the actor resolves from the URL.
 * The permission probe is `can`, not `authorize`, so loading the page records nothing in the org's
 * activity log.
 *
 * Past both, the page's reads are prefetched in-process through the read router and hydrated, so the
 * first paint carries Open now's rows and the routing map, and the browser issues no read on mount
 * (RUBRIC B1). Their skeleton is the `<Suspense>` fallback below — the page's real layout — not
 * `loading.tsx`, which shows before the gates are known and so promises no shape at all.
 */
export default async function AlertsRoute({ searchParams }: { searchParams: SearchParams }) {
	const actor = await currentActor();
	const canView = (await getPdp().can(actor, "view_alerts", { type: "alert" })).allowed;
	if (!canView) {
		return (
			<div className="p-6">
				<RegionRefusal refusal="forbidden" subject="alerts" />
			</div>
		);
	}
	// Below the plan gate, an org whose gifted plan ended keeps its hub on view, read-only, with the
	// owner's strip (#8089); any other org gets the upsell.
	if (!getEntitlements(actor).alerting && (await readPlanLapse(actor)) === null) {
		return <FeatureUpsell feature="alerting" />;
	}
	return (
		<Suspense fallback={<AlertsSkeleton />}>
			<PrefetchedAlerts searchParams={searchParams} />
		</Suspense>
	);
}

/** Whether a cached query is one of this route's own reads, and answered — the `dehydrate` filter. */
function isAlertsRead(query: Pick<Query, "queryKey" | "state">): boolean {
	const [path] = query.queryKey;
	return query.state.status === "success" && Array.isArray(path) && path[0] === "alerts";
}

/**
 * Prefetches exactly the keys the page reads on first paint:
 * - `alerts.settings` — the plan gate, `canManage`, the event catalog, the condition options;
 * - the PRISTINE rule and destination lists (`{}`), which the routing map draws and the dialogs
 *   select and cross-reference against;
 * - Open now's first page, pristine and for the URL's filters — the key the list settles on once it
 *   has read the link (#4980) — `{ view: "open" }` again for a pristine link, which TanStack dedupes;
 * - `alerts.routing` and `alerts.ruleStats`, the routing map's live facts.
 * Open now is a keyset list, so its keys are INFINITE queries holding their first page — the exact
 * key `useKeysetList(orpc.alerts.open, query)` asks for.
 * A read that fails is not dehydrated; its section renders its own error after a client retry. The
 * `[org]` layout shares this request's QueryClient and hands its shell reads over through its own
 * boundary, so only this route's reads are serialized here.
 */
async function PrefetchedAlerts({ searchParams }: { searchParams: SearchParams }) {
	const filtered = alertsQueriesFromUrl(paramReader(await searchParams));
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	await Promise.all([
		queryClient.prefetchQuery(rpc.alerts.settings.queryOptions()),
		queryClient.prefetchQuery(rpc.alerts.policies.queryOptions({ input: {} })),
		queryClient.prefetchQuery(rpc.alerts.channels.queryOptions({ input: {} })),
		queryClient.prefetchInfiniteQuery(openAlertsFirstPage(rpc, { view: "open" })),
		queryClient.prefetchInfiniteQuery(openAlertsFirstPage(rpc, filtered.open)),
		queryClient.prefetchQuery(rpc.alerts.routing.queryOptions()),
		queryClient.prefetchQuery(rpc.alerts.ruleStats.queryOptions()),
	]);
	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isAlertsRead })}>
			<AlertsPage />
		</HydrationBoundary>
	);
}

/**
 * The Open now list's first page as an infinite query, keyed exactly as
 * `useKeysetList(orpc.alerts.open, query)` asks for it (components/alerts/open-now.tsx), so the page
 * paints what is wrong on first paint. The resolved disclosure reads only when opened.
 */
function openAlertsFirstPage(rpc: ReturnType<typeof serverOrpc>, query: NormalizedOpenQuery) {
	return rpc.alerts.open.infiniteOptions({
		input: (cursor: string | null) => (cursor === null ? query : { ...query, cursor }),
		initialPageParam: null,
		getNextPageParam: (last) => last.nextCursor,
	});
}
