// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { ApprovalReview } from "@/components/approvals/approval-review";
import { getQueryClient } from "@/lib/query/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** A UUID: the only shape the read by id accepts. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("approvals.metadata");
	return pageMetadata({ title: t("reviewTitle"), description: t("reviewDescription") });
}

/**
 * `/{org}/~/approvals/{id}` — one approval request's FULL REVIEW (approvals final design 2026-12-26 §2–§3,
 * founder approval of the same day, which superseded the earlier "no separate approval page" ruling).
 * A destroy or project delete, a plan over 25 resources and a production second-person review are
 * approved here and only here — the decision refuses them from anywhere else (lib/approvals/decide.ts).
 * Prefetches the request's read and, once it is known, the plan result the Changes tab reads and the story
 * the default Conversation tab reads,
 * so the page paints without a client fetch. An id that cannot be an approval, or one whose read answers
 * that the person may not see it, is this route's not-found (`not-found.tsx`): missing and invisible read
 * the same words, with the id left in the URL. Any other failure is left to the page, which offers a retry.
 */
export default async function ApprovalReviewRoute({ params }: { params: Promise<{ org: string; id: string }> }) {
	const { org, id } = await params;
	const queryClient = getQueryClient();
	if (!UUID.test(id)) notFound();
	const rpc = serverOrpc();
	const read = await queryClient
		.fetchQuery(rpc.approvals.get.queryOptions({ input: { id }, retry: false }))
		.then((sheet) => ({ sheet, refusal: null }))
		.catch((error: unknown) => ({ sheet: null, refusal: readRefusalOf(error) }));
	if (read.refusal === "not-found" || read.refusal === "forbidden") notFound();
	const planJobId = read.sheet?.approval.plan_job_id ?? null;
	// The Conversation tab is the default, so its story is part of the first paint too (B1).
	await Promise.all([
		planJobId ? queryClient.prefetchQuery(rpc.jobs.planResult.queryOptions({ input: { id: planJobId }, retry: false })) : null,
		read.sheet ? queryClient.prefetchQuery(rpc.approvals.events.queryOptions({ input: { id }, retry: false })) : null,
	]);
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<ApprovalReview key={id} approvalId={id} orgSlug={org} />
		</HydrationBoundary>
	);
}
