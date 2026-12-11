"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Menu } from "lucide-react";
import { useTranslations } from "next-intl";
import { DownloadCliButton } from "@/components/download-cli-button";
import { EnvSwitcher } from "@/components/env-switcher";
import { HeaderBreadcrumbs } from "@/components/header-breadcrumbs";
import { OrgAvatar } from "@/components/org/org-avatar";
import { SetupGuideButton } from "@/components/onboarding/setup-guide";
import { ProjectSwitcher } from "@/components/project-switcher";
import { SHELL_HEADER } from "@/components/shell/shell-metrics";
import { useActiveWorkspaceOrg } from "@/lib/stores/use-workspace-store";
import { Button } from "@repo/ui/button";
import { AskAiButton } from "./ask-ai-button";
import { CRUMB_BOX } from "./crumb-strip";

/**
 * The main-column topbar: project / env quick-switchers on the left, the route breadcrumb
 * centered as plain text, and the CLI download on the right. Below `md` the breadcrumb is not in
 * this row: it is a strip under the header that names the current page (`./crumb-strip.ts`).
 *
 * ── WHY THIS IS A GRID AND NOT A FLEX ROW ────────────────────────────────────────────────────
 *
 * The breadcrumb used to be centered OUT OF FLOW — `absolute left-1/2 -translate-x-1/2` over an
 * `ml-auto` action cluster, with nothing between them reserving space. At 768 (the narrowest
 * width `md:` shows the breadcrumb at, and the last one before the sidebar appears and gives the
 * header back its room) the two collide, and the collision is real rather than cosmetic: the
 * outer box was `pointer-events-none` but the inner one turned pointer events back on, so the
 * hit areas genuinely overlapped. The audit measured it on NINE routes as one shell defect:
 * the env switcher over the breadcrumb by 43x20 on the settings routes, and the breadcrumb over
 * `Ask AI` by 55x20 on `/[org]/~/support/cases/[id]` (#3805, R4).
 *
 * Three tracks fix it by construction — the clusters and the breadcrumb cannot reach each other
 * because they are in different columns.
 *
 * `minmax(max-content,1fr)` on the two side tracks rather than a bare `auto` is what keeps the
 * breadcrumb OPTICALLY CENTERED. The two are equal `1fr`, so wherever there is room to spare
 * they grow by the same amount and the middle track lands on the header's centre line, exactly
 * where the old absolute box put it; the `max-content` floor is what stops either cluster from
 * being squeezed. Only when there is no spare room does the floor win and the breadcrumb sit
 * where the space actually is. Measured, before → after, at the rubric's four widths: the
 * crumb's offset from the header centre is 0 at 1280/1440/1920 in both layouts, and at 768 it
 * moves by +45 / +18 / −58 px depending on the route — which is the whole trade, and it is paid
 * only at the width that was broken.
 *
 * The breadcrumb keeps `empty:hidden`, so a route with no trail reserves no space: an empty middle
 * track is zero wide. Every route under `[org]` has a trail (the bare overview's is "Overview"),
 * which is what lets the strip below `md` take a fixed height from `<main>`.
 *
 * ── THE MENU BUTTON CARRIES THE ORG (#6135, F028) ────────────────────────────────────────────
 *
 * Below `lg` the org switcher lives only in the drawer, so the closed mobile header used to say
 * nothing about WHICH organization the page is in. The hamburger now shows the org's avatar with a
 * small menu glyph, and its accessible name says both what it does and where you are. It costs no
 * width at 400px, where this row already holds six controls; switching stays in the drawer.
 *
 * The org comes from the workspace context the `[org]` layout seeds (#6114), so the server render
 * already names it. Until that context is there the button is the bare menu icon named "Open
 * navigation" — never a guessed "Personal" avatar for a tenant the page is not on.
 */
export function Topbar({ onOpenSidebar }: { onOpenSidebar: () => void }) {
	const org = useActiveWorkspaceOrg();
	const t = useTranslations("shell.topbar");
	return (
		<header className={`relative grid ${SHELL_HEADER} shrink-0 grid-cols-[minmax(max-content,1fr)_auto_minmax(max-content,1fr)] items-center gap-1 border-b bg-background px-2 sm:px-4`}>
			<div className="flex items-center gap-1">
				<Button
					variant="ghost"
					size="icon"
					className="h-9 w-9 shrink-0 lg:hidden"
					onClick={onOpenSidebar}
					aria-label={org ? t("openNavigationIn", { org: org.name }) : t("openNavigation")}
				>
					{org ? (
						// `aria-hidden`: the button's name already says the org, and a logo `<img>`
						// carries the org name as its `alt` — announced twice otherwise.
						<span aria-hidden className="relative" data-slot="menu-org-avatar">
							<OrgAvatar name={org.name} logo={org.logo} size={24} className="rounded-full" />
							<Menu className="absolute -right-1 -bottom-1 size-3 rounded-sm bg-background" />
						</span>
					) : (
						<Menu className="h-5 w-5" />
					)}
				</Button>

				<ProjectSwitcher />
				<EnvSwitcher />
			</div>

			{/* Centered breadcrumb — plain text. It truncates inside its own track instead of growing
			    across the clusters. Below `md` the same box is the strip under the header. */}
			<div className="flex min-w-0 justify-center">
				<div data-slot="topbar-crumbs" className={CRUMB_BOX}>
					<HeaderBreadcrumbs />
				</div>
			</div>

			<div className="flex items-center justify-end gap-1.5">
				<AskAiButton />
				<SetupGuideButton />
				<DownloadCliButton />
			</div>
		</header>
	);
}
