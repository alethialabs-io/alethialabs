// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// "Repositories the app can see" — the list inside the installed GitHub connector sheet (GIT-G3
// canvas; #8719), on the console list standard (lib/query/README.md → "Paging").
//
// SOURCE. The same rows the repository picker reads (#8680, `readActiveInstallationRepos`): the
// org's ACTIVE installations' `git_installation_repos` with `removed_at` null. A suspended
// installation lends nothing, because the App cannot read its repositories. Nothing here calls
// GitHub: the webhook keeps those rows current, and this is a database read.
//
// SCOPE. Every read runs under `withActorScope` (RLS) AND names the org, as the picker's read does,
// so a project the viewer may not see is not named as a usage either.
//
// PAGING. Alphabetical — a person looks a repository up by its name — through the codec's TEXT
// mode: `lower(full_name) COLLATE "C"`, then the row id, ascending, an opaque cursor carrying the
// database's own folding, and an exact `nextCursor` from reading one row more. No facets and no
// count: there is no filter bar here, and lists carry no counts.
//
// USAGES. For the PAGE's repositories only, four reads (never one per row): the projects whose
// design file the repository holds (`projects.design_repo_id`), and the projects that use it as a
// scanned source (`project_source_repos`), a BYO IaC module (`project_iac_sources`) or a BYO chart
// (`project_addons`, source `byo`). The last three are matched by URL as well as by id, because a
// source attached before the App, an IaC module and a chart carry only the URL; the URL is
// narrowed in SQL by a contains-match on `owner/name` and decided in JS by `githubFullName`, the
// same parser the CLI's refusal uses.

import { and, eq, ilike, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { withActorScope } from "@/lib/db";
import { likeTerm } from "@/lib/db/like";
import {
	gitInstallationRepos,
	gitInstallations,
	projectAddons,
	projectIacSources,
	projectSourceRepos,
	projects,
} from "@/lib/db/schema";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { githubFullName } from "@/lib/git/github-app/connector-state";
import type { GitProviderHosts } from "@/lib/git/provider-host";
import {
	KEYSET_DEFAULT_LIMIT,
	type KeysetListPage,
	type KeysetTextPageRequest,
	keysetFetchLimit,
	keysetListPage,
	keysetTextAfter,
	keysetTextOrderBy,
	keysetTextPage,
	keysetTextSortKey,
} from "./keyset";

/** How a project uses a repository, in the order a row lists them. */
export const REPOSITORY_USAGE_KINDS = ["design", "source", "iac", "chart"] as const;

/** One way a project uses a repository. */
export type RepositoryUsageKind = (typeof REPOSITORY_USAGE_KINDS)[number];

/** One project that uses a repository, and every way it does. */
export interface RepositoryProjectUsage {
	projectId: string;
	projectName: string;
	/** The project's URL slug, or null for a project that has none (the link is then omitted). */
	projectSlug: string | null;
	kinds: RepositoryUsageKind[];
}

/** One repository the org's GitHub App can see, with the projects that use it. */
export interface GitHubAppRepositoryItem {
	/** The `git_installation_repos` row id — the list's tiebreaker and the row key. */
	id: string;
	/** `owner/name` as GitHub calls it today. */
	fullName: string;
	private: boolean;
	defaultBranch: string;
	/** The projects that use it, by name. Empty when none does. */
	usages: RepositoryProjectUsage[];
}

/** One page of the list, in the shared keyset shape. No facets: the list has no filter bar. */
export type GitHubAppRepositoriesPage = KeysetListPage<GitHubAppRepositoryItem, null>;

/** The repository's sort text: its full name, folded by the codec's text mode. */
const REPO_SORT: SQL = keysetTextSortKey(gitInstallationRepos.full_name);

/** A usage read before it is grouped: one project, one way, one repository. */
export interface UsageRead {
	repoId: string;
	projectId: string;
	projectName: string;
	projectSlug: string | null;
	kind: RepositoryUsageKind;
}

/** A URL-keyed usage row: a project's source, IaC module or chart, named by URL (and maybe by id). */
interface UrlUsageRow {
	projectId: string;
	projectName: string;
	projectSlug: string | null;
	url: string | null;
	installationRepoId?: string | null;
}

/**
 * The page's repositories each URL-keyed row names: the row's `installation_repo_id` when it has one,
 * otherwise the repository whose `owner/name` the URL spells (without regard to case). Pure.
 */
export function matchUrlUsages(
	rows: readonly UrlUsageRow[],
	kind: RepositoryUsageKind,
	repoIdByName: ReadonlyMap<string, string>,
	pageIds: ReadonlySet<string>,
	hosts: GitProviderHosts,
): UsageRead[] {
	const out: UsageRead[] = [];
	for (const row of rows) {
		let repoId: string | undefined;
		if (row.installationRepoId && pageIds.has(row.installationRepoId)) {
			repoId = row.installationRepoId;
		} else if (row.url) {
			const name = githubFullName(row.url, hosts);
			repoId = name ? repoIdByName.get(name.toLowerCase()) : undefined;
		}
		if (repoId) {
			out.push({ repoId, projectId: row.projectId, projectName: row.projectName, projectSlug: row.projectSlug, kind });
		}
	}
	return out;
}

/**
 * Groups usage reads into each repository's project list: one entry per project, its kinds once each
 * and in {@link REPOSITORY_USAGE_KINDS} order, projects by name (then id). Pure.
 */
export function groupUsages(reads: readonly UsageRead[]): Map<string, RepositoryProjectUsage[]> {
	const byRepo = new Map<string, Map<string, RepositoryProjectUsage>>();
	for (const r of reads) {
		const projectsOfRepo = byRepo.get(r.repoId) ?? new Map<string, RepositoryProjectUsage>();
		const usage = projectsOfRepo.get(r.projectId) ?? {
			projectId: r.projectId,
			projectName: r.projectName,
			projectSlug: r.projectSlug,
			kinds: [],
		};
		if (!usage.kinds.includes(r.kind)) usage.kinds.push(r.kind);
		projectsOfRepo.set(r.projectId, usage);
		byRepo.set(r.repoId, projectsOfRepo);
	}
	const out = new Map<string, RepositoryProjectUsage[]>();
	for (const [repoId, usages] of byRepo) {
		const list = [...usages.values()].map((u) => ({
			...u,
			kinds: REPOSITORY_USAGE_KINDS.filter((k) => u.kinds.includes(k)),
		}));
		list.sort((a, b) => a.projectName.localeCompare(b.projectName) || (a.projectId < b.projectId ? -1 : 1));
		out.set(repoId, list);
	}
	return out;
}

/**
 * One page of the repositories the org's active GitHub App installations can see, alphabetical, each
 * with the projects that use it. `universeEmpty` (first page only) is true when the installations
 * list no repository at all.
 */
export async function queryGitHubAppRepositoriesPage(
	actor: { userId: string; orgId: string },
	request: KeysetTextPageRequest = { limit: KEYSET_DEFAULT_LIMIT },
): Promise<GitHubAppRepositoriesPage> {
	const firstPage = request.cursor === undefined;
	return withActorScope(actor, async (tx) => {
		const fetched = await tx
			.select({
				id: gitInstallationRepos.id,
				fullName: gitInstallationRepos.full_name,
				private: gitInstallationRepos.private,
				defaultBranch: gitInstallationRepos.default_branch,
				sortText: sql<string>`${REPO_SORT}`,
			})
			.from(gitInstallationRepos)
			.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
			.where(
				and(
					eq(gitInstallations.org_id, actor.orgId),
					eq(gitInstallations.status, "active"),
					isNull(gitInstallationRepos.removed_at),
					keysetTextAfter(REPO_SORT, gitInstallationRepos.id, request.cursor),
				),
			)
			.orderBy(...keysetTextOrderBy(REPO_SORT, gitInstallationRepos.id))
			.limit(keysetFetchLimit(request.limit));
		const cut = keysetTextPage(fetched, request.limit, (r) => ({ text: r.sortText, id: r.id }));

		let usages = new Map<string, RepositoryProjectUsage[]>();
		if (cut.rows.length > 0) {
			const ids = cut.rows.map((r) => r.id);
			const pageIds = new Set(ids);
			const repoIdByName = new Map(cut.rows.map((r) => [r.fullName.toLowerCase(), r.id]));
			const named = (column: PgColumn) =>
				or(...cut.rows.map((r) => ilike(column, likeTerm(r.fullName))));
			const projectCols = { projectId: projects.id, projectName: projects.project_name, projectSlug: projects.slug };
			const [designs, sources, iac, charts] = await Promise.all([
				tx
					.select({ ...projectCols, repoId: projects.design_repo_id })
					.from(projects)
					.where(and(eq(projects.org_id, actor.orgId), inArray(projects.design_repo_id, ids))),
				tx
					.select({ ...projectCols, url: projectSourceRepos.repo_url, installationRepoId: projectSourceRepos.installation_repo_id })
					.from(projectSourceRepos)
					.innerJoin(projects, eq(projects.id, projectSourceRepos.project_id))
					.where(
						and(
							eq(projects.org_id, actor.orgId),
							or(inArray(projectSourceRepos.installation_repo_id, ids), named(projectSourceRepos.repo_url)),
						),
					),
				tx
					.select({ ...projectCols, url: projectIacSources.repo_url })
					.from(projectIacSources)
					.innerJoin(projects, eq(projects.id, projectIacSources.project_id))
					.where(and(eq(projects.org_id, actor.orgId), named(projectIacSources.repo_url))),
				tx
					.select({ ...projectCols, url: projectAddons.chart_repo })
					.from(projectAddons)
					.innerJoin(projects, eq(projects.id, projectAddons.project_id))
					.where(and(eq(projects.org_id, actor.orgId), eq(projectAddons.source, "byo"), named(projectAddons.chart_repo))),
			]);
			const hosts = configuredGitProviderHosts();
			usages = groupUsages([
				...designs.flatMap((d) =>
					d.repoId && pageIds.has(d.repoId)
						? [{ repoId: d.repoId, projectId: d.projectId, projectName: d.projectName, projectSlug: d.projectSlug, kind: "design" as const }]
						: [],
				),
				...matchUrlUsages(sources, "source", repoIdByName, pageIds, hosts),
				...matchUrlUsages(iac, "iac", repoIdByName, pageIds, hosts),
				...matchUrlUsages(charts, "chart", repoIdByName, pageIds, hosts),
			]);
		}

		const rows: GitHubAppRepositoryItem[] = cut.rows.map((r) => ({
			id: r.id,
			fullName: r.fullName,
			private: r.private,
			defaultBranch: r.defaultBranch,
			usages: usages.get(r.id) ?? [],
		}));
		const page = { rows, nextCursor: cut.nextCursor };
		// A first page with no rows is the whole universe, so it is empty exactly when no row came back.
		return keysetListPage(page, firstPage ? { facets: null, universeEmpty: rows.length === 0 } : null);
	});
}
