// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { Suspense } from "react";
import { getTranslations } from "next-intl/server";
import { isRunnersRead, prefetchRunnersList } from "@/components/runners/runners-prefetch";
import { runnersQueryFromUrl } from "@/components/runners/runners-query";
import { RunnersSkeleton } from "@/components/runners/runners-skeleton";
import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
import Link from "next/link";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { getEntitlements } from "@/lib/authz/entitlements";
import { currentActor } from "@/lib/authz/guard";
import { type PlanLapse, readPlanLapse, readRunnerWindDownEnd } from "@/lib/gifts/lapse";
import { deploymentMode } from "@/lib/billing/config";
import { staffSwitchedOff } from "@/lib/entitlements/ledger";
import { globalHref } from "@/lib/routing";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { RunnersClient } from "./runners-client";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("runners.metadata");
	return pageMetadata({ title: t("title"), description: t("description") });
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Runners route (#6123, ADR 0005).
 *
 * THE PLAN GATE IS DECIDED HERE, ON THE SERVER, before anything that looks like the page renders. A
 * hosted tenant whose plan does not include BYO runners gets the upsell and nothing else — no read is
 * prefetched for it, and no skeleton of a grid is shown first (F021: the old route showed a runner
 * grid's skeleton, then the client learned the entitlement and swapped in the upsell). Self-managed
 * operators are never gated. The entitlement is the actor's, resolved from the ADDRESS like every read.
 *
 * Entitled, the page's reads are prefetched in-process through the read router and hydrated, so the
 * first paint carries data and the browser issues no read on mount (RUBRIC B1). Their skeleton is the
 * `<Suspense>` fallback below — the page's real layout — not `loading.tsx`, which shows before the
 * gate is known and so promises no shape at all.
 */
export default async function RunnersRoute({
	params,
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: SearchParams;
}) {
	const actor = await currentActor();
	const hosted = deploymentMode() === "hosted";
	// Staff paused the org's own runners during an incident (a staff switch-off of byoRunners, which
	// the job claim honours too): say so, and where to ask. Never an upgrade offer: the org may well
	// pay for them. Asked only when the entitlement is off, so every other org reads nothing more.
	if (!getEntitlements(actor).byoRunners && (await staffSwitchedOff(actor.orgId, "byoRunners"))) {
		return <RunnersPausedByIncident org={(await params).org} />;
	}
	// Below the plan gate, an org whose gifted plan or Enterprise contract ended keeps its runners on
	// view, read-only, with the owner's strip (#8089). They still plan and tear down (unless staff paused them in an incident, handled above); new deploys follow
	// Hobby's limits until the wind-down ends, then pause (#8143, programmables.sql lapsed_claim_verdict).
	// Any other org gets the upsell.
	let lapse: PlanLapse | null = null;
	let windDownEnd: string | null = null;
	if (hosted && !getEntitlements(actor).byoRunners) {
		lapse = await readPlanLapse(actor);
		if (lapse === null) return <FeatureUpsell feature="byoRunners" />;
		if (!lapse.viewerReadOnly) windDownEnd = await readRunnerWindDownEnd(actor.orgId);
	}
	return (
		<Suspense fallback={<RunnersSkeleton hosted={hosted} />}>
			<PrefetchedRunners searchParams={searchParams} hosted={hosted} lapse={lapse} windDownEnd={windDownEnd} />
		</Suspense>
	);
}

/**
 * Prefetches exactly the keys the client reads on first paint:
 * - the FIRST keyset page of `runners.page` (#7484, `prefetchRunnersList`) for the pristine grid
 *   (`{}`), which the client renders before its filter store has read the link, and for the URL's
 *   filters, the key it settles on once it has (#4980, F8) — `{}` twice for a pristine link, which
 *   TanStack dedupes;
 * - `runners.list`, the unfiltered universe the Versions panel, the default flags and the pickers
 *   read — a different question from a filtered page, not a leftover;
 * - `runners.fleet` and `runners.fleetEconomics`, only where the Pools column renders (self-managed);
 *   the economics read answers null, without a recorded refusal, to anyone who does not manage it.
 * A read that fails is not dehydrated; its region renders its own error after a client retry. Only
 * `runners.*` is dehydrated here: the `[org]` layout hands over the shell's reads itself (R6 C-34).
 */
async function PrefetchedRunners({
	searchParams,
	hosted,
	lapse,
	windDownEnd,
}: {
	searchParams: SearchParams;
	hosted: boolean;
	lapse: PlanLapse | null;
	windDownEnd: string | null;
}) {
	const filtered = runnersQueryFromUrl(paramReader(await searchParams));
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	await Promise.all([
		prefetchRunnersList(queryClient, {}),
		prefetchRunnersList(queryClient, filtered),
		queryClient.prefetchQuery(rpc.runners.list.queryOptions()),
		hosted ? undefined : queryClient.prefetchQuery(rpc.runners.fleet.queryOptions()),
		hosted ? undefined : queryClient.prefetchQuery(rpc.runners.fleetEconomics.queryOptions()),
	]);

	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isRunnersRead })}>
			<RunnersClient hosted={hosted} lapse={lapse} windDownEnd={windDownEnd} />
		</HydrationBoundary>
	);
}

/**
 * The runners page while Alethia has paused the organization's own runners during an incident: what
 * happened, what it means for their jobs and cloud, and where to ask. Existing primitives only.
 */
async function RunnersPausedByIncident({ org }: { org: string }) {
	const t = await getTranslations("runners.incident");
	return (
		<EmptyState
			data-state="paused-by-incident"
			title={t("title")}
			description={t("description")}
			action={
				<Button variant="outline" size="sm" nativeButton={false} render={<Link href={globalHref(org, "support")} />}>
					{t("contactSupport")}
				</Button>
			}
		/>
	);
}
