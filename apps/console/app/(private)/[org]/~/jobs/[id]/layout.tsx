// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { getTranslations } from "next-intl/server";
import { readPaneOpening } from "@/components/jobs/jobs-prefetch";
import { PaneOpeningProvider } from "@/components/jobs/workspace/pane-opening";
import { getQueryClient } from "@/lib/query/client";
import { pageMetadata } from "@/lib/seo/page-metadata";

// The job detail page is a client component (live log streaming), so its metadata lives on
// this server layout. The title carries the short job id from the route.
export async function generateMetadata({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const t = await getTranslations("jobs.metadata");
	return pageMetadata({
		title: t("detailTitle", { id: id.slice(0, 8) }),
		description: t("detailDescription"),
	});
}

/**
 * The job page's layout: its metadata, and how the job opens (`readPaneOpening`) for the route's
 * skeleton, which renders under it (`components/jobs/workspace/pane-opening.tsx` says why a layout).
 */
export default async function JobDetailLayout({
	children,
	params,
}: {
	children: React.ReactNode;
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const opening = await readPaneOpening(getQueryClient(), id);
	return <PaneOpeningProvider opening={opening}>{children}</PaneOpeningProvider>;
}
