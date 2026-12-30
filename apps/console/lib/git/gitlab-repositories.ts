// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitLab projects a person's OAuth link is a member of, for the repository picker.
//
// PAGED. The picker used to read one page of 100 and stop, so a member of more than 100 projects
// could never pick the rest (create-project audit CP-26). It now follows GitLab's keyset pagination:
// `pagination=keyset` with `order_by=id`, the one order GitLab's projects API pages by keyset, and
// the `Link: <…>; rel="next"` header GitLab answers with. Keyset rather than offset paging because
// GitLab caps offset paging of large listings and keyset stays cheap at any depth. The `next` link is
// followed only on the configured GitLab host, so the token is never sent anywhere else.
//
// ORDERED BY LAST ACTIVITY. Keyset paging cannot order by activity, so the pages are read in id
// order and the whole listing is then sorted by `last_activity_at`, most recent first. GitLab moves
// that time on a push (and on other project activity), which is the order the picker wants.
//
// Nothing here logs the token.

import { z } from "zod";
import type { Repository, RepositoryAuthErrorCode } from "@/app/server/actions/git/types";

/** GitLab's largest page. */
const PER_PAGE = 100;
/** Pages read per listing: at most 1000 projects, the same bound the GitHub picker has. */
export const GITLAB_MAX_PAGES = 10;
/** Bound on one GitLab request. */
const TIMEOUT_MS = 15_000;

/** The `fetch` this module calls; injectable for tests. */
export type GitLabFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The answer of {@link listGitLabRepositories}. */
export type GitLabRepositoriesResult =
	| { ok: true; repositories: Repository[] }
	| { ok: false; message: string; status: number | null; authErrorCode?: RepositoryAuthErrorCode };

/** One project of `GET /api/v4/projects`. */
const projectSchema = z.object({
	id: z.number().int(),
	name: z.string(),
	path_with_namespace: z.string(),
	web_url: z.string(),
	visibility: z.string(),
	default_branch: z.string().nullish(),
	last_activity_at: z.string().nullish(),
});

/** The first page's URL on `baseUrl`. */
export function gitlabProjectsUrl(baseUrl: string): string {
	return `${baseUrl}/api/v4/projects?membership=true&per_page=${PER_PAGE}&pagination=keyset&order_by=id&sort=desc`;
}

/** The `rel="next"` URL of a `Link` header, or null when there is none. */
export function nextLink(header: string | null): string | null {
	if (!header) return null;
	for (const part of header.split(",")) {
		const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
		if (match?.[1]) return match[1];
	}
	return null;
}

/** A project row as a picker `Repository`, with the time it last moved for the sort; null for a row it cannot read. */
function toRepository(row: unknown): { repo: Repository; activity: number } | null {
	const parsed = projectSchema.safeParse(row);
	if (!parsed.success) return null;
	const p = parsed.data;
	const activity = p.last_activity_at ? Date.parse(p.last_activity_at) : Number.NaN;
	return {
		repo: {
			id: p.id.toString(),
			name: p.name,
			full_name: p.path_with_namespace,
			url: p.web_url,
			private: p.visibility !== "public",
			default_branch: p.default_branch || "main",
			provider: "gitlab",
		},
		activity: Number.isNaN(activity) ? 0 : activity,
	};
}

/**
 * Lists the GitLab projects `token` is a member of on `baseUrl`, every page up to
 * {@link GITLAB_MAX_PAGES}, most recently active first. A failed page is the answer, with GitLab's
 * own text, never a short list presented as the whole one.
 */
export async function listGitLabRepositories(
	baseUrl: string,
	token: string,
	fetchImpl: GitLabFetch = fetch,
): Promise<GitLabRepositoriesResult> {
	const rows: { repo: Repository; activity: number }[] = [];
	let url: string | null = gitlabProjectsUrl(baseUrl);
	for (let page = 0; url && page < GITLAB_MAX_PAGES; page++) {
		const res = await fetchImpl(url, {
			headers: { Authorization: `Bearer ${token}` },
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) {
			return {
				ok: false,
				status: res.status,
				message: `Failed to fetch GitLab repos: ${await res.text()}`,
				...(res.status === 401 ? { authErrorCode: "unauthorized" as const } : {}),
			};
		}
		const body: unknown = await res.json();
		for (const row of Array.isArray(body) ? body : []) {
			const read = toRepository(row);
			if (read) rows.push(read);
		}
		const next = nextLink(res.headers.get("link"));
		url = next && next.startsWith(`${baseUrl}/`) ? next : null;
	}
	rows.sort((a, b) => b.activity - a.activity);
	return { ok: true, repositories: rows.map((r) => r.repo) };
}
