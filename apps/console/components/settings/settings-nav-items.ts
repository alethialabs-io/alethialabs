// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure data for the settings information architecture. Kept out of the JSX component
// (settings-nav.tsx) so non-UI consumers — e.g. the command palette — can import the
// list without dragging a "use client" component module into their graph.

import type { DeploymentMode } from "@alethia/enterprise-api";
import {
	BadgeCheck,
	Bot,
	CreditCard,
	GitPullRequest,
	KeyRound,
	KeySquare,
	Network,
	Plug,
	ScrollText,
	Settings2,
	ShieldCheck,
	Tags,
	Users,
	UsersRound,
	type LucideIcon,
} from "lucide-react";

/** Which scope(s) a settings section appears in: the org (`~`) and/or inside a project. */
export type SettingsScopeKind = "org" | "project";

/** One settings section. `sub` resolves under the active scope →
 * `/{org}/~/settings/{sub}` (org) or `/{org}/{project}/settings/{sub}` (project). */
export interface SettingsNavItem {
	label: string;
	sub: string;
	icon: LucideIcon;
	/** Scopes this section is shown in. Org-only surfaces (billing, SSO, …) omit "project". */
	scopes: SettingsScopeKind[];
	/**
	 * The one deployment this section exists on, or absent for every deployment. Billing is the
	 * hosted service's (Stripe); License is a self-managed instance's (#6939), in Billing's slot.
	 */
	deployment?: DeploymentMode;
}

// One flat list, in display order. Every section is always visible within its scope —
// plan-gated surfaces (Teams, Roles, Access, SSO) render their own in-page upsell when
// locked rather than hiding behind a wall, so the nav carries no lock state. Usage moved
// out to a top-level route; Activity (the former Audit Log) is available on every plan.
// Project scope exposes the project-scopable surfaces — General (rename/delete this project),
// Access (grants on this project), and Activity (this project's events); org-wide concerns
// (Billing/Members/Teams/Roles/SSO) stay org-only. The project order follows this list: General ·
// Access · Activity. The three agent surfaces (AGT-L2) sit together after Access: Agents (the org's
// policy), Service tokens and Connected agents. Each is visible to anyone with `org:view`; each page
// decides editability from the PDP's answer, never the nav.
//
// ONE deployment filter (#6939, design signed off 2026-12-06): Billing exists on the hosted service
// and License on a self-managed instance, in the same slot. That is a fact about the instance, not a
// lock state, so it is the only thing besides scope that hides an entry.
export const SETTINGS_NAV_ITEMS: SettingsNavItem[] = [
	{ label: "General", sub: "general", icon: Settings2, scopes: ["org", "project"] },
	{
		label: "Preview environments",
		sub: "preview",
		icon: GitPullRequest,
		scopes: ["project"],
	},
	{ label: "Billing", sub: "billing", icon: CreditCard, scopes: ["org"], deployment: "hosted" },
	{ label: "License", sub: "license", icon: BadgeCheck, scopes: ["org"], deployment: "self-managed" },
	{ label: "Members", sub: "members", icon: Users, scopes: ["org"] },
	{ label: "Teams", sub: "teams", icon: UsersRound, scopes: ["org"] },
	{ label: "Roles", sub: "roles", icon: ShieldCheck, scopes: ["org"] },
	{ label: "Access", sub: "access", icon: Network, scopes: ["org", "project"] },
	{ label: "Agents", sub: "agents", icon: Bot, scopes: ["org"] },
	{ label: "Service tokens", sub: "tokens", icon: KeySquare, scopes: ["org"] },
	{ label: "Connected agents", sub: "connected", icon: Plug, scopes: ["org"] },
	{ label: "Single Sign-On", sub: "sso", icon: KeyRound, scopes: ["org"] },
	{ label: "Classification", sub: "classification", icon: Tags, scopes: ["org"] },
	{ label: "Activity", sub: "activity", icon: ScrollText, scopes: ["org", "project"] },
];

/**
 * The sections visible in a given scope on a given deployment, in display order. A deployment that
 * is not known (`null`: rendered outside the shell) shows neither Billing nor License: neither is
 * offered on a guess.
 */
export function settingsNavItemsForScope(
	scope: SettingsScopeKind,
	deployment: DeploymentMode | null,
): SettingsNavItem[] {
	return SETTINGS_NAV_ITEMS.filter(
		(item) => item.scopes.includes(scope) && (item.deployment === undefined || item.deployment === deployment),
	);
}
