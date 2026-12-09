// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

// The job detail page is a client component (live log streaming), so its metadata lives on
// this thin server layout. The title carries the short job id from the route.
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

export default function JobDetailLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	return children;
}
