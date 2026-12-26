// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { getTranslations } from "next-intl/server";
import { AccessChangeReview } from "@/components/approvals/access-change-review";
import { getQueryClient } from "@/lib/query/client";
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
 * one, or one the person may not see, renders "not available" in the same words.
 */
export default async function AccessChangeReviewRoute({ params }: { params: Promise<{ org: string; id: string }> }) {
	const { org, id } = await params;
	const queryClient = getQueryClient();
	if (UUID.test(id)) {
		await queryClient.prefetchQuery(serverOrpc().approvals.accessChanges.get.queryOptions({ input: { id }, retry: false }));
	}
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<AccessChangeReview key={id} changeId={id} orgSlug={org} />
		</HydrationBoundary>
	);
}
