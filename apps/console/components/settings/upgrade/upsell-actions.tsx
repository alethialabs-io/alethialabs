"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button } from "@repo/ui/button";
import { planMeta } from "@repo/plan-catalog";
import { useUpgradeSheet } from "@/components/org/upgrade-sheet-provider";
import { TalkToSalesButton } from "@/components/enterprise/talk-to-sales-sheet";
import { FEATURE_UPSELLS, type GatedFeature } from "./feature-catalog";

/**
 * The shared call-to-action row for a gated feature: Learn more (docs) · Upgrade to the
 * required tier · Talk to sales (enterprise only). The Pro upgrade opens the in-place
 * upgrade sheet (not a route to Billing) so buying is one click; Talk to sales opens the
 * in-app request sheet (#8255), which replaced the link out to the marketing site's form.
 * Used by both <FeatureUpsell> (in-page panel) and <UpgradeDialog> (modal) so the CTAs
 * never drift.
 */
export function UpsellActions({ feature }: { feature: GatedFeature }) {
	const { openUpgrade } = useUpgradeSheet();
	const meta = FEATURE_UPSELLS[feature];
	const planName = planMeta(meta.requiredPlan).name;

	// Learn more is an `<a href>` that opens a new tab, so it is a LINK, and `@repo/ui/button` says
	// so for any `render` element with an `href` (#5444). "Upgrade to …" and "Talk to sales" open a
	// sheet in place, so they are buttons. tests/components/settings/upsell-actions-link-role.test.tsx
	// pins both.
	return (
		<div className="flex flex-wrap items-center justify-center gap-2">
			{meta.requiredPlan === "enterprise" ? (
				<TalkToSalesButton variant="default" />
			) : (
				<Button size="sm" onClick={openUpgrade}>
					Upgrade to {planName}
				</Button>
			)}
			<Button size="sm" variant="ghost" nativeButton={false} render={<a href={meta.learnMoreHref} target="_blank" rel="noreferrer" />}>
				Learn more
			</Button>
		</div>
	);
}
