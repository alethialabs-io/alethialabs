// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { OrgGeneral } from "@/components/settings/general/org-general";
import { getQueryClient } from "@/lib/query/client";
import { serverOrpc } from "@/lib/rpc/server";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("settings.metadata");
	return pageMetadata({ title: t("generalTitle"), description: t("generalDescription") });
}

/**
 * `/{org}/~/settings/general` (#6128, ADR 0005 D1.5). Prefetches EXACTLY the keys the page reads —
 * `settings.org`, the exception limit (whose answer decides whether that section is a form or a
 * value, and the sentence at the top), and the member list (whether Leave is open to an owner) — in
 * process through the read router, and hands the dehydrated cache to the client, so the first paint
 * is the loaded page and the server render and the first client render agree (settings General
 * freeze, 2026-12-31). The caller's role comes from the workspace context the org layout hydrates.
 * `loading.tsx` covers the prefetch window.
 *
 * A refused or failed prefetch is not dehydrated; the client asks once and renders the refusal or
 * the error (never the skeleton) — `OrgGeneral`'s four renders.
 */
export default async function GeneralPage() {
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	await Promise.all([
		queryClient.prefetchQuery(rpc.settings.org.queryOptions()),
		queryClient.prefetchQuery(rpc.evidence.exceptionPolicy.queryOptions()),
		queryClient.prefetchQuery(rpc.members.list.queryOptions({ input: undefined })),
	]);
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<OrgGeneral />
		</HydrationBoundary>
	);
}
