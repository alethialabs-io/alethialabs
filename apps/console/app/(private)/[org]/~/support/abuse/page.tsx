// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { headers } from "next/headers";
import { AbuseForm } from "@/components/support/abuse/abuse-form";
import { auth } from "@/lib/auth";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { getTranslations } from "next-intl/server";

/** The page's tab title and description, in the viewer's language. */
export async function generateMetadata() {
	const t = await getTranslations("support.metadata");
	return pageMetadata({ title: t("abuseTitle"), description: t("abuseDescription") });
}

/**
 * The abuse-report route. Prefills the notification email from the signed-in user's session,
 * keys the report's tab draft by their id, and renders the {@link AbuseForm}, which submits and
 * redirects to the case thread.
 */
export default async function ReportAbusePage({
	params,
}: {
	params: Promise<{ org: string }>;
}) {
	const { org } = await params;
	const session = await auth.api.getSession({ headers: await headers() });

	return <AbuseForm orgSlug={org} defaultEmail={session?.user?.email} viewerId={session?.user?.id} />;
}
