// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("settings.metadata");
	return pageMetadata({ title: t("generalTitle"), description: t("generalDescription") });
}

/** /{org}/~/settings → General, the first section (always available on every plan). */
export default async function SettingsIndex({
	params,
}: {
	params: Promise<{ org: string }>;
}) {
	const { org } = await params;
	redirect(`/${org}/~/settings/general`);
}
