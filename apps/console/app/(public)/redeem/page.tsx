// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { AuthShell } from "@/components/auth/auth-shell";
import { TypedCodeForm } from "@/components/gifts/redeem/typed-code-form";
import { deploymentMode } from "@/lib/billing/config";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** Whether the deployment has hosted plans is read at request time. */
export const dynamic = "force-dynamic";

/** The tab title and link preview, in the visitor's language. */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("auth.meta.redeem");
	return pageMetadata({ title: t("title"), description: t("description") });
}

/**
 * Redeem a code typed by hand (#8003, gift-design SPEC §2.1). Signed in or not: the form opens the
 * code's own link, which asks for sign-in when it needs it. A self-managed deployment has no hosted
 * plans to redeem, so the page is not there.
 */
export default function RedeemPage() {
	if (deploymentMode() !== "hosted") notFound();
	return (
		<AuthShell>
			<TypedCodeForm />
		</AuthShell>
	);
}
