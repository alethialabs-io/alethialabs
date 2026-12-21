"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Check, Plus } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { RegionError } from "@repo/ui/region-error";
import { SwitcherTrigger } from "@/components/shell/switcher-trigger";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { ProviderIcon } from "@repo/ui/provider-icon";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@repo/ui/command";
import { useCommandSearch } from "@repo/ui/command-search";
import { Popover, PopoverContent } from "@repo/ui/popover";
import { Separator } from "@repo/ui/separator";
import { Skeleton } from "@repo/ui/skeleton";
import { readStatusOf } from "@/lib/query/read-status";
import { useProjectsQuery } from "@/lib/query/use-projects-query";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { globalHref, projectHref } from "@/lib/routing";

/** A project's search text: its name, ranked by the shared ranker in `@repo/ui/command-search`
 * (exact, prefix, word start, substring — never cmdk's scattered-letter match, F038). */
const projectSearchText = (p: { project_name: string }): string => p.project_name;

/**
 * Header project switcher — the Vercel combobox between org and env. Lists the org's projects
 * (flat, from the projects store) and navigates to `/{org}/{project}`. Persistent across the
 * whole org (overview, `~` global pages, and project drilldowns) so you can jump into a project
 * from anywhere — shows the active project on a `/{org}/{project}/…` route, else "Select a
 * project". Hidden only on the legacy `/dashboard` tree or when the org has no projects.
 */
export function ProjectSwitcher() {
	const router = useRouter();
	const t = useTranslations("shell.projectSwitcher");
	const pathname = usePathname();
	const orgSlug = useActiveOrgSlug();
	const [open, setOpen] = useState(false);
	// Prefetched by the `[org]` layout (#6114), so the active project is named on first paint.
	const projectsQuery = useProjectsQuery();
	const { data: projects = [], isSuccess: projectsLoaded } = projectsQuery;
	// "No projects yet." is a fact about the org, so it is said only about a list that ANSWERED: a
	// failed read gets a retry and a refused one its own note, never the empty state (#6114).
	const listStatus = readStatusOf(projectsQuery);
	// The query starts empty each time the popover opens.
	const projectSearch = useCommandSearch(projects, projectSearchText, { open });

	// Render across the whole org (overview, `~` global pages, project drilldowns) — never the
	// legacy `/dashboard/*` tree. The active project is only the one in a `/{org}/{project}/…`
	// path (segs[1] that isn't the reserved `~`); elsewhere there's no active selection.
	const segs = pathname.split("/").filter(Boolean);
	const inOrg = segs.length >= 1 && segs[0] !== "dashboard";
	const projectSlug = segs[1] !== "~" ? segs[1] : undefined;

	// Always present within an org (even with 0 projects → "All projects" + a Create entry);
	// only the legacy /dashboard tree opts out.
	if (!inOrg) return null;

	const active = projects.find((p) => p.slug === projectSlug) ?? null;

	const handleSelect = (slug: string) => {
		setOpen(false);
		router.push(projectHref(orgSlug, slug));
	};

	const startCreate = () => {
		setOpen(false);
		router.push(globalHref(orgSlug, "new"));
	};

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<SwitcherTrigger
				variant="topbar"
				open={open}
				ariaLabel={t("switch")}
				leading={
					active?.cloud_provider ? (
						<span className="flex h-5 w-5 shrink-0 items-center justify-center rounded border text-muted-foreground">
							<ProviderIcon provider={active.cloud_provider} size={12} />
						</span>
					) : undefined
				}
				// On a project route whose list is not there yet (only after a failed prefetch), the
				// address names the project — never "All projects", which is a different selection.
				label={active?.project_name ?? (projectSlug && !projectsLoaded ? projectSlug : t("all"))}
			/>
			<PopoverContent className="w-72 p-0" align="start">
				<Command
					label={t("find")}
					search={projectSearch.search}
					onSearchChange={projectSearch.onSearchChange}
					filteredItems={projectSearch.results}
				>
					{projects.length > 0 ? (
						<>
							<CommandInput placeholder={t("findPlaceholder")} className="h-9" />
							<CommandList>
								{/* Only on a genuine search miss — never as the empty-org state. */}
								<CommandEmpty>{t("empty")}</CommandEmpty>
								<CommandGroup heading={t("group")}>
									{projectSearch.results.map((p) => (
										<CommandItem
											key={p.id}
											onSelect={() => p.slug && handleSelect(p.slug)}
											className="gap-2"
										>
											<span className="flex-1 truncate">{p.project_name}</span>
											{p.id === active?.id && (
												<Check className="h-4 w-4 shrink-0" />
											)}
										</CommandItem>
									))}
								</CommandGroup>
							</CommandList>
						</>
					) : listStatus === "error" ? (
						<RegionError
							title={t("loadFailed")}
							onRetry={() => void projectsQuery.refetch()}
						/>
					) : listStatus === "forbidden" ? (
						<p data-state="forbidden" className="px-3 py-3 text-ui-sm text-muted-foreground">
							You can&apos;t list this organization&apos;s projects.
						</p>
					) : listStatus === "pending" ? (
						<div role="status" aria-label={t("loading")} className="space-y-1.5 p-2">
							<Skeleton className="h-7 w-full" />
							<Skeleton className="h-7 w-full" />
						</div>
					) : (
						<EmptyState title={t("none")} className="px-3 py-6" />
					)}
					<Separator />
					{/* Pinned footer — outside CommandList so search never hides it. */}
					<div className="p-1">
						<Button
							variant="ghost"
							onClick={startCreate}
							className="w-full justify-start gap-2 px-2"
						>
							<Plus className="h-4 w-4 shrink-0 text-muted-foreground" />
							<span className="text-sm">{t("create")}</span>
						</Button>
					</div>
				</Command>
			</PopoverContent>
		</Popover>
	);
}
