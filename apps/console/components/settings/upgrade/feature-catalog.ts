// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Single source of truth for the plan-gated settings surfaces: which plan unlocks each,
// its icon, and the "Learn more" docs link. The upsell's words (an action-oriented title and a
// one-line value proposition per feature) are in the `plans.upsell.features.<feature>` messages.
// Consumed by <FeatureUpsell> (the in-page panel that replaces a gated empty state) and
// <UpgradeDialog> (the modal shown when a gated action is attempted). Pure data — no JSX — so non-UI callers can read it.

import {
	BellRing,
	KeyRound,
	ShieldCheck,
	UserPlus,
	UsersRound,
	Workflow,
	type LucideIcon,
} from "lucide-react";
import type { CatalogPlanId } from "@repo/plan-catalog";

/** The plan-gated settings features that show an upsell instead of a hard wall. */
export type GatedFeature =
	| "teams"
	| "access"
	| "roles"
	| "sso"
	| "invite"
	| "alerting"
	| "byoRunners";

export interface FeatureUpsellMeta {
	/** The lowest plan that unlocks the feature — drives the "Upgrade to {name}" label
	 *  and whether the enterprise "Contact Sales" CTA is shown. */
	requiredPlan: Extract<CatalogPlanId, "pro" | "enterprise">;
	icon: LucideIcon;
	/** Relative docs link (rewritten to the docs zone) for the "Learn more" CTA. */
	learnMoreHref: string;
}

export const FEATURE_UPSELLS: Record<GatedFeature, FeatureUpsellMeta> = {
	teams: {
		requiredPlan: "enterprise",
		icon: UsersRound,
		learnMoreHref: "/docs/guides/access/teams",
	},
	access: {
		requiredPlan: "enterprise",
		icon: KeyRound,
		learnMoreHref: "/docs/guides/access/access-portal",
	},
	roles: {
		requiredPlan: "enterprise",
		icon: ShieldCheck,
		learnMoreHref: "/docs/concepts/access-control/roles-and-permissions",
	},
	sso: {
		requiredPlan: "enterprise",
		icon: KeyRound,
		learnMoreHref: "/docs/guides/access/sso",
	},
	invite: {
		requiredPlan: "pro",
		icon: UserPlus,
		learnMoreHref: "/docs/guides/access/members-and-invitations",
	},
	alerting: {
		requiredPlan: "pro",
		icon: BellRing,
		learnMoreHref: "/docs/guides/alerts",
	},
	byoRunners: {
		requiredPlan: "pro",
		icon: Workflow,
		learnMoreHref: "/docs/guides/runners/self-operated",
	},
};
