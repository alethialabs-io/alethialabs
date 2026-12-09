"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { localizePlan, planMeta } from "@repo/plan-catalog";
import { useUpgradeSheet } from "@/components/org/upgrade-sheet-provider";
import { TalkToSalesButton } from "@/components/enterprise/talk-to-sales-sheet";
import { LICENSE } from "@/components/settings/license/license-copy";
import { useShellEdition } from "@/components/shell/shell-edition-provider";
import { globalHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { FEATURE_UPSELLS, type GatedFeature } from "./feature-catalog";
import { upsellModeOf } from "./upsell-requirement";

/**
 * The shared call-to-action row for a gated feature. Used by both <FeatureUpsell> (in-page panel)
 * and <UpgradeDialog> (modal), so the two switch on ONE deployment answer and never drift.
 *
 * On the hosted service: Upgrade to the required tier · Talk to sales (enterprise only) · Learn
 * more. The Pro upgrade opens the in-place upgrade sheet (not a route to Billing) so buying is one
 * click; Talk to sales opens the in-app request sheet (#8255).
 *
 * On a self-managed instance (#6939, artboards C2–C6): View license · Learn more. No Stripe sheet,
 * no Talk to sales sheet (it posts to this instance's own server, which never reaches Alethia
 * Labs) and no hosted link: the instance license is the only thing that unlocks a feature there.
 */
export function UpsellActions({ feature }: { feature: GatedFeature }) {
	const { openUpgrade } = useUpgradeSheet();
	const edition = useShellEdition();
	const orgSlug = useActiveOrgSlug();
	const meta = FEATURE_UPSELLS[feature];
	const mode = upsellModeOf(meta, edition);
	const t = useTranslations("plans.upsell");
	const planName = localizePlan(planMeta(meta.requiredPlan), useLocale()).name;

	// Learn more is an `<a href>` that opens a new tab, so it is a LINK, and `@repo/ui/button` says
	// so for any `render` element with an `href` (#5444). "Upgrade to …" and "Talk to sales" open a
	// sheet in place, so they are buttons. View license navigates, so it is a link.
	// tests/components/settings/upsell-actions-link-role.test.tsx pins them.
	const learnMore = (
		<Button size="sm" variant="ghost" nativeButton={false} render={<a href={meta.learnMoreHref} target="_blank" rel="noreferrer" />}>
			{t("learnMore")}
		</Button>
	);
	if (mode.kind === "self-managed") {
		return (
			<div className="flex flex-wrap items-center justify-center gap-2">
				<Button size="sm" nativeButton={false} render={<Link href={globalHref(orgSlug, "settings/license")} />}>
					{LICENSE.viewLicense}
				</Button>
				{learnMore}
			</div>
		);
	}
	return (
		<div className="flex flex-wrap items-center justify-center gap-2">
			{meta.requiredPlan === "enterprise" ? (
				<TalkToSalesButton variant="default" />
			) : (
				<Button size="sm" onClick={openUpgrade}>
					{t("upgradeTo", { plan: planName })}
				</Button>
			)}
			{learnMore}
		</div>
	);
}
