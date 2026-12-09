// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { permanentRedirect } from "next/navigation";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { LicensePage } from "@/components/settings/license/license-page";
import { LicenseReadFailed } from "@/components/settings/license/license-read-failed";
import { ForbiddenError } from "@/lib/authz/types";
import { deploymentMode } from "@/lib/billing/config";
import { readLicensePage } from "@/lib/license/read";
import type { LicensePageRead } from "@/lib/license/types";
import { globalHref } from "@/lib/routing";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("settings.metadata");
	return pageMetadata({ title: t("licenseTitle"), description: t("licenseDescription") });
}

/**
 * `/{org}/~/settings/license` — the instance's Enterprise license (EDN-E4, #6939). Self-managed only:
 * on the hosted service a license does not exist, and the route redirects to Billing (design Q5),
 * where a hosted org's Enterprise state lives.
 *
 * One server read (lib/license/read.ts), so the whole page loads at once behind `loading.tsx`. A
 * viewer without `org:view` gets the refusal as the page's own state; a read that fails gets the
 * region error with Try again (E2), never a thrown page.
 */
export default async function LicenseRoute({ params }: { params: Promise<{ org: string }> }) {
	const { org } = await params;
	if (deploymentMode() === "hosted") permanentRedirect(globalHref(org, "settings/billing"));
	let read: LicensePageRead;
	try {
		read = await readLicensePage();
	} catch (err) {
		if (err instanceof ForbiddenError) {
			const t = await getTranslations("settings.page");
			return <RegionRefusal refusal="forbidden" subject={t("licenseSubject")} />;
		}
		return <LicenseReadFailed />;
	}
	return <LicensePage read={read} orgSlug={org} now={new Date().toISOString()} />;
}
