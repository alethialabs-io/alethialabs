"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The in-page upsell panel. Unlike the old SettingsGate, this does NOT replace the page —
// it sits where a gated feature's empty state / primary action would, while the rest of
// the surface stays visible (read-only). Shown when an Enterprise/Pro feature is locked.

import { useLocale, useTranslations } from "next-intl";
import { localizePlan, planMeta } from "@repo/plan-catalog";
import { EmptyState } from "@repo/ui/empty";
import { cn } from "@repo/ui/utils";
import { useShellEdition } from "@/components/shell/shell-edition-provider";
import { FEATURE_UPSELLS, type GatedFeature } from "./feature-catalog";
import { UpsellActions } from "./upsell-actions";
import { upsellModeOf } from "./upsell-requirement";

/**
 * A polished "available on {plan}" panel for a gated feature (on a self-managed instance, "requires
 * an Enterprise license").
 *
 * Composed from `EmptyState`, not hand-rolled, and the two are genuinely the same thing: this
 * panel stands exactly where a locked feature's rows would have been, which is the definition
 * §6 gives an empty state. Hand-rolling it meant a user who cannot use a feature yet met a
 * different shape of "nothing here" from a user whose list is simply empty.
 *
 * `level={3}` keeps the heading rung this panel already occupied — `EmptyState` renders its
 * title as a plain `<div>` by default, which would have quietly dropped it out of the outline.
 */
export function FeatureUpsell({
	feature,
	title,
	blurb,
	className,
}: {
	feature: GatedFeature;
	/**
	 * The page's own heading for the panel, when its sentence already says which plan it comes with
	 * ("Single sign-on comes with Enterprise"). The hosted "Available on the … plan." line is then
	 * left out, because it would say the same thing twice; a self-managed instance keeps its license
	 * line, which says something else.
	 */
	title?: string;
	/** The page's own sentence, with `title`. */
	blurb?: string;
	className?: string;
}) {
	const meta = FEATURE_UPSELLS[feature];
	const Icon = meta.icon;
	const t = useTranslations("plans.upsell");
	const locale = useLocale();
	// "Available on the {plan} plan." on the hosted service; "Requires an Enterprise license." on a
	// self-managed instance (#6939, Q6). One answer, shared with UpsellActions and UpgradeDialog.
	const mode = upsellModeOf(meta, useShellEdition());
	const requirement =
		mode.kind === "hosted"
			? t("availableOn", { plan: localizePlan(planMeta(meta.requiredPlan), locale).name })
			: mode.requirement;

	return (
		<EmptyState
			// `Empty` sets `border-dashed` but deliberately leaves the WIDTH to the caller, and
			// Tailwind's preflight zeroes it — so the bare `border` here is what makes the dashed
			// outline this panel has always had actually paint.
			className={cn("border border-border bg-surface-sunken", className)}
			level={3}
			icon={<Icon />}
			title={title ?? t(`features.${feature}.title`)}
			description={
				<>
					{blurb ?? t(`features.${feature}.blurb`)}
					{title !== undefined && mode.kind === "hosted" ? null : (
						<span className="mt-2 block text-ui-sm font-medium text-text-secondary">
							{requirement}
						</span>
					)}
				</>
			}
			action={<UpsellActions feature={feature} />}
		/>
	);
}
