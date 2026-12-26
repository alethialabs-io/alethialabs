// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AccessChangeReview } from "@/components/approvals/access-change-review";
import { getQueryClient } from "@/lib/query/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** A UUID: the only shape the read by id accepts. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("approvals.metadata");
	return pageMetadata({ title: t("changeTitle"), description: t("reviewDescription") });
}

/**
 * `/{org}/~/approvals/changes/{id}` — one access change request on its own page (approvals final design
 * 2026-12-26 §7). Prefetches its read so the page paints without a client fetch; an id that cannot be
 * one, or one whose read answers that the person may not see it, is this route's not-found
 * (`not-found.tsx`), in the same words either way.
 */
export default async function AccessChangeReviewRoute({ params }: { params: Promise<{ org: string; id: string }> }) {
	const { org, id } = await params;
	const queryClient = getQueryClient();
	if (!UUID.test(id)) notFound();
	const refusal = await queryClient
		.fetchQuery(serverOrpc().approvals.accessChanges.get.queryOptions({ input: { id }, retry: false }))
		.then(() => null)
		.catch((error: unknown) => readRefusalOf(error));
	if (refusal === "not-found" || refusal === "forbidden") notFound();
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<AccessChangeReview key={id} changeId={id} orgSlug={org} />
		</HydrationBoundary>
	);
}
