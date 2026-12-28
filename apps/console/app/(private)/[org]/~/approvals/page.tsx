// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { prefetchApprovalsRoute } from "@/components/approvals/approvals-prefetch";
import { ApprovalsInbox } from "@/components/approvals/approvals-inbox";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("approvals.metadata");
	return pageMetadata({ title: t("title"), description: t("description") });
}

/**
 * The approvals route: the triage inbox of the approved final design (2026-12-26) — the rail of
 * requests (Waiting on you · On others · Decided) beside the open request, which the URL names
 * (`?selected=<id>`, or `?change=<id>` for an access change). The server prefetches exactly the keys
 * the first paint reads — the inbox's first keyset page for the pristine view and for the link's
 * filters, and the named request's read — so a link an agent printed opens straight onto the decision.
 * `loading.tsx` covers the prefetch window.
 *
 * Each request also has its own page, its FULL REVIEW (`[id]/`, and `changes/[id]/` for an access
 * change). Founder ruling 2026-12-26, which supersedes the earlier "no separate approval page"
 * ruling: a destroy or project delete, a plan over 25 resources, or a production second-person review
 * is approved only there, and the decision refuses it from anywhere else (lib/approvals/decide.ts).
 */
export default async function ApprovalsRoute({
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const queryClient = getQueryClient();
	await prefetchApprovalsRoute(queryClient, paramReader(await searchParams));
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<ApprovalsInbox />
		</HydrationBoundary>
	);
}
