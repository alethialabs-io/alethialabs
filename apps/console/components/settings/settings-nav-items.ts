// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure data for the settings information architecture. Kept out of the JSX component
// (settings-nav.tsx) so non-UI consumers — e.g. the command palette — can import the
// list without dragging a "use client" component module into their graph.

import {
	BadgeCheck,
	Bot,
	CreditCard,
	GitPullRequest,
	KeyRound,
	KeySquare,
	Network,
	ScrollText,
	Settings2,
	ShieldCheck,
	Tags,
	Users,
	UsersRound,
	type LucideIcon,
} from "lucide-react";
import { previewsOffered } from "./preview/previews-offered";

/** Which of Billing and License fills the plan slot on this instance. */
export type SettingsPlanSlot = "billing" | "license";

/** Which scope(s) a settings section appears in: the org (`~`) and/or inside a project. */
export type SettingsScopeKind = "org" | "project";

/** Every settings section's path segment — also its key in the `settings.nav` message namespace. */
export type SettingsSub =
	| "general"
	| "preview"
	| "billing"
	| "license"
	| "members"
	| "teams"
	| "roles"
	| "access"
	| "agents"
	| "tokens"
	| "connected"
	| "sso"
	| "classification"
	| "activity";

/** One settings section. `sub` resolves under the active scope →
 * `/{org}/~/settings/{sub}` (org) or `/{org}/{project}/settings/{sub}` (project). */
export interface SettingsNavItem {
	/** The English name, for non-UI consumers; the nav renders `settings.nav.<sub>` instead. */
	label: string;
	sub: SettingsSub;
	icon: LucideIcon;
	/** Scopes this section is shown in. Org-only surfaces (billing, SSO, …) omit "project". */
	scopes: SettingsScopeKind[];
	/**
	 * The plan slot this section fills, or absent for a section every instance has. Billing where
	 * plans are sold; License on a self-managed instance that sells none (#6939), in Billing's slot.
	 * Decided by `settingsPlanSlot` (components/shell/shell-edition.ts).
	 */
	slot?: SettingsPlanSlot;
}

// One flat list, in display order. Every section is always visible within its scope —
// plan-gated surfaces (Teams, Roles, Access, SSO) render their own in-page upsell when
// locked rather than hiding behind a wall, so the nav carries no lock state. Usage moved
// out to a top-level route; Activity (the former Audit Log) is available on every plan.
// Project scope exposes the project-scopable surfaces — General (rename/delete this project),
// Access (grants on this project), and Activity (this project's events); org-wide concerns
// (Billing/Members/Teams/Roles/SSO) stay org-only. The project order follows this list: General ·
// Access · Activity. The three agent surfaces (AGT-L2) sit together after Access: Agents (the org's
// policy) and Service tokens; the third, Connected agents, moved onto Connectors as its Agents group
// (2026-12-26). Each is visible to anyone with `org:view`; each page
// decides editability from the PDP's answer, never the nav.
//
// ONE instance filter (#6939, design signed off 2026-12-06): Billing where plans are sold and License
// on a self-managed instance, in the same slot. That is a fact about the instance, not a lock state.
// The other thing besides scope that hides an entry is a product fact: Preview environments stays out
// while no deploy renders previews (`preview/previews-offered.ts`).
export const SETTINGS_NAV_ITEMS: SettingsNavItem[] = [
	{ label: "General", sub: "general", icon: Settings2, scopes: ["org", "project"] },
	{
		label: "Preview environments",
		sub: "preview",
		icon: GitPullRequest,
		scopes: ["project"],
	},
	{ label: "Billing", sub: "billing", icon: CreditCard, scopes: ["org"], slot: "billing" },
	{ label: "License", sub: "license", icon: BadgeCheck, scopes: ["org"], slot: "license" },
	{ label: "Members", sub: "members", icon: Users, scopes: ["org"] },
	{ label: "Teams", sub: "teams", icon: UsersRound, scopes: ["org"] },
	{ label: "Roles", sub: "roles", icon: ShieldCheck, scopes: ["org"] },
	{ label: "Access", sub: "access", icon: Network, scopes: ["org", "project"] },
	{ label: "Agents", sub: "agents", icon: Bot, scopes: ["org"] },
	{ label: "Service tokens", sub: "tokens", icon: KeySquare, scopes: ["org"] },
	{ label: "Single Sign-On", sub: "sso", icon: KeyRound, scopes: ["org"] },
	{ label: "Classification", sub: "classification", icon: Tags, scopes: ["org"] },
	{ label: "Activity", sub: "activity", icon: ScrollText, scopes: ["org", "project"] },
];

/**
 * The sections visible in a given scope, with the given plan slot, in display order. No slot
 * (`null`: an edition that is not known) shows neither Billing nor License: neither is offered on a
 * guess. Preview environments is listed only while `previewsOffered()` says a deploy renders them.
 */
export function settingsNavItemsForScope(
	scope: SettingsScopeKind,
	slot: SettingsPlanSlot | null,
): SettingsNavItem[] {
	return SETTINGS_NAV_ITEMS.filter(
		(item) =>
			item.scopes.includes(scope) &&
			(item.slot === undefined || item.slot === slot) &&
			(item.sub !== "preview" || previewsOffered()),
	);
}
