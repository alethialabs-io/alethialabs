"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Repositories the app can see" inside the installed GitHub connector sheet (GIT-G3 canvas; #8719):
// the org's active installations' repositories, alphabetical, each with the projects that use it as
// their design file or as a source, an IaC module or a chart. Paged on the console list standard —
// one keyset page at a time through `useKeysetList`, then `ListFooter` — with no count anywhere. The
// rows come from the database the webhook keeps current; nothing here calls GitHub.

import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { Lock } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ListFooter } from "@/components/list/list-footer";
import type {
	GitHubAppRepositoryItem,
	RepositoryProjectUsage,
	RepositoryUsageKind,
} from "@/lib/queries/github-app-repositories";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";

/** How a row says each way a project uses the repository (the canvas: "design file of", "source of"). */
const USAGE_LABEL: Record<RepositoryUsageKind, string> = {
	design: "design file of",
	source: "source of",
	iac: "IaC module of",
	chart: "chart of",
};

/** The list's filter: none. A constant, so the infinite query's key never changes under it. */
const NO_FILTER = {};

/** "design file of, source of Shop" — one project's usages, its name linked when it has a slug. */
function UsageLine({ usage, orgSlug }: { usage: RepositoryProjectUsage; orgSlug: string }) {
	const kinds = usage.kinds.map((k) => USAGE_LABEL[k]).join(", ");
	const label = kinds.charAt(0).toUpperCase() + kinds.slice(1);
	return (
		<li className="text-ui-xs text-muted-foreground">
			{label}{" "}
			{usage.projectSlug ? (
				<Link href={projectHref(orgSlug, usage.projectSlug)} className="text-foreground hover:underline">
					{usage.projectName}
				</Link>
			) : (
				<span className="text-foreground">{usage.projectName}</span>
			)}
		</li>
	);
}

/** One repository: its name on GitHub, whether it is private, and the projects that use it. */
function RepositoryRow({ repo, orgSlug }: { repo: GitHubAppRepositoryItem; orgSlug: string }) {
	return (
		<li data-list-item="" className="space-y-1 px-3 py-2">
			<div className="flex items-center gap-1.5">
				<a
					href={`https://github.com/${repo.fullName}`}
					target="_blank"
					rel="noopener noreferrer"
					className="min-w-0 truncate font-mono text-ui-sm text-foreground hover:underline"
				>
					{repo.fullName}
				</a>
				{repo.private && <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="Private" />}
			</div>
			{repo.usages.length > 0 ? (
				<ul className="space-y-0.5">
					{repo.usages.map((u) => (
						<UsageLine key={u.projectId} usage={u} orgSlug={orgSlug} />
					))}
				</ul>
			) : (
				<p className="text-ui-xs text-muted-foreground">Not used by a project yet</p>
			)}
		</li>
	);
}

/**
 * The "Repositories the app can see" section. Drawn only for an org with an active installation;
 * the read refuses a viewer without `view` on connectors, and the section then says it could not load.
 */
export function GitHubAppRepositories() {
	const { org: orgSlug } = useParams<{ org: string }>();
	const list = useKeysetList(orpc.connectors.githubAppRepositories, NO_FILTER);

	return (
		<section className="space-y-2" data-slot="github-app-repositories">
			<SectionHeading level={3} title="Repositories the app can see" />
			{list.isPending ? (
				<div className="space-y-2" aria-hidden>
					<Skeleton className="h-10 w-full" />
					<Skeleton className="h-10 w-full" />
					<Skeleton className="h-10 w-full" />
				</div>
			) : list.query.isError ? (
				<EmptyState
					className="px-4 py-6"
					title="Couldn't load the repositories."
					action={
						<Button variant="outline" size="sm" onClick={() => void list.query.refetch()}>
							Retry
						</Button>
					}
				/>
			) : list.universeEmpty ? (
				<EmptyState
					className="px-4 py-6"
					title="No repositories granted yet."
					description="Select Manage on GitHub to give the app access to a repository."
				/>
			) : (
				<div className="space-y-2">
					<ul className="divide-y divide-border/50 rounded-lg border border-border/50">
						{list.rows.map((repo) => (
							<RepositoryRow key={repo.id} repo={repo} orgSlug={orgSlug} />
						))}
					</ul>
					<ListFooter list={list} />
				</div>
			)}
		</section>
	);
}
