// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bitbucket Cloud repositories a person's OAuth link can see, for the repository picker and the
// CLI.
//
// Why this is two steps and not one call. The picker used to ask `GET /2.0/repositories?role=member`,
// the cross-workspace listing. Atlassian removed the cross-workspace APIs (CHANGE-2770): that path is
// no longer in Bitbucket's published OpenAPI document (`swagger.v3.json`, read 2026-12-25), and on
// production it answered a linked account that owns a workspace with a private repository with an
// empty list. The supported route is per workspace:
//
//   1. `GET /2.0/user/workspaces` (scope `account`): every workspace the caller can reach, each row
//      `{ administrator, workspace: { slug, uuid, ... } }`.
//   2. `GET /2.0/repositories/{workspace}` (scope `repository`): that workspace's repositories the
//      caller can see. No `role` filter: `role=member` means EXPLICIT read access, and a workspace
//      owner's access to its own repositories is implicit, so it would hide exactly those.
//
// Both are paginated (`next` is a full URL, `pagelen` at most 100). The OAuth link asks for both
// scopes (`lib/auth/index.ts`, `scopes: ["account", "repository"]`).
//
// A failed listing is a result with Bitbucket's own reason, never an empty list: an empty picker
// reads "No repositories found for this account", which is a claim about the account, not about
// the request.
//
// Nothing here logs the token.

import { z } from "zod";
import type { Repository, RepositoryAuthErrorCode } from "@/app/server/actions/git/types";

/** Bitbucket Cloud's REST API root; a `next` link off this host is never followed. */
export const BITBUCKET_API = "https://api.bitbucket.org/2.0";
/** Bitbucket's largest page. */
const PAGE_LEN = 100;
/** Pages read per listing: 1000 workspaces, or 1000 repositories in one workspace. */
const MAX_PAGES = 10;
/** Bound on one Bitbucket request. */
const TIMEOUT_MS = 15_000;

/** The `fetch` this module calls; injectable for tests. */
export type BitbucketFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The answer of `listBitbucketRepositories`. */
export type BitbucketRepositoriesResult =
	| { ok: true; repositories: Repository[] }
	| {
			ok: false;
			/** A sentence for the picker, carrying Bitbucket's own reason. */
			message: string;
			/** Bitbucket's HTTP status, or null when it did not answer. */
			status: number | null;
			authErrorCode?: RepositoryAuthErrorCode;
	  };

/** One row of `GET /2.0/user/workspaces`. */
const workspaceAccessSchema = z.object({
	workspace: z.object({ slug: z.string().min(1) }),
});

/** One row of `GET /2.0/repositories/{workspace}`. */
const repositorySchema = z.object({
	uuid: z.string(),
	name: z.string(),
	full_name: z.string(),
	is_private: z.boolean(),
	mainbranch: z.object({ name: z.string() }).nullish(),
	links: z.object({ html: z.object({ href: z.string() }) }),
});

/** A Bitbucket page: `values` plus an optional `next` URL. */
const pageSchema = z.object({
	values: z.array(z.unknown()).optional(),
	next: z.string().optional(),
});

/** Bitbucket's error body: `{ type: "error", error: { message, detail? } }`. */
const errorBodySchema = z.object({
	error: z.object({ message: z.string().optional(), detail: z.unknown().optional() }),
});

type PageFailure = Extract<BitbucketRepositoriesResult, { ok: false }>;

/** Bitbucket's reason out of an error body, or the body's first 300 characters. */
function reasonOf(body: string): string {
	try {
		const parsed = errorBodySchema.safeParse(JSON.parse(body));
		if (parsed.success) {
			const { message, detail } = parsed.data.error;
			const extra = typeof detail === "string" && detail.length > 0 ? ` (${detail})` : "";
			if (message) return `${message}${extra}`;
		}
	} catch {
		// Not JSON: the text itself is the reason.
	}
	const trimmed = body.trim();
	return trimmed.length > 0 ? trimmed.slice(0, 300) : "no reason given";
}

/** Maps a non-2xx answer for `what` to a failure carrying Bitbucket's reason. */
function failureOf(status: number, body: string, what: string): PageFailure {
	const reason = reasonOf(body);
	if (status === 401) {
		return {
			ok: false,
			status,
			message: `Bitbucket refused the linked account's token while listing ${what}: ${reason}`,
			authErrorCode: /access token expired/i.test(body) ? "token_expired" : "unauthorized",
		};
	}
	if (status === 403) {
		return {
			ok: false,
			status,
			message:
				`Bitbucket answered 403 while listing ${what}: ${reason}. The Bitbucket link needs the ` +
				"Account: Read and Repositories: Read permissions; reconnect Bitbucket to grant them.",
		};
	}
	return { ok: false, status, message: `Bitbucket answered ${status} while listing ${what}: ${reason}` };
}

/**
 * Reads every page of the listing at `firstUrl`, returning each row `parse` accepts. A row it
 * refuses is skipped, not fatal: one odd repository must not hide the rest.
 */
async function readPages<T>(
	firstUrl: string,
	token: string,
	what: string,
	parse: (row: unknown) => T | null,
	fetchImpl: BitbucketFetch,
): Promise<{ ok: true; rows: T[] } | PageFailure> {
	const rows: T[] = [];
	let url: string | undefined = firstUrl;
	for (let page = 0; url && page < MAX_PAGES; page++) {
		let res: Response;
		try {
			res = await fetchImpl(url, {
				headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
				redirect: "error",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch {
			return { ok: false, status: null, message: `Bitbucket did not answer while listing ${what}. Try again in a few minutes.` };
		}
		const body = await res.text();
		if (!res.ok) return failureOf(res.status, body, what);
		let json: unknown;
		try {
			json = JSON.parse(body);
		} catch {
			return { ok: false, status: res.status, message: `Bitbucket sent an unreadable answer while listing ${what}.` };
		}
		const parsed = pageSchema.safeParse(json);
		if (!parsed.success) {
			return { ok: false, status: res.status, message: `Bitbucket sent an unexpected answer while listing ${what}.` };
		}
		for (const row of parsed.data.values ?? []) {
			const value = parse(row);
			if (value !== null) rows.push(value);
		}
		// Bitbucket's `next` is a full URL; the token goes to Bitbucket's API host and nowhere else.
		const next = parsed.data.next;
		url = next && next.startsWith(`${BITBUCKET_API}/`) ? next : undefined;
	}
	return { ok: true, rows };
}

/** A workspace slug out of a `/2.0/user/workspaces` row, or null. */
function workspaceSlug(row: unknown): string | null {
	const parsed = workspaceAccessSchema.safeParse(row);
	return parsed.success ? parsed.data.workspace.slug : null;
}

/** A picker `Repository` out of a `/2.0/repositories/{workspace}` row, or null. */
export function toBitbucketRepository(row: unknown): Repository | null {
	const parsed = repositorySchema.safeParse(row);
	if (!parsed.success) return null;
	const repo = parsed.data;
	return {
		id: repo.uuid,
		name: repo.name,
		full_name: repo.full_name,
		url: repo.links.html.href,
		private: repo.is_private,
		default_branch: repo.mainbranch?.name || "main",
		provider: "bitbucket",
	};
}

/**
 * Lists the repositories `token` (a person's Bitbucket OAuth access token) can see, workspace by
 * workspace. A workspace whose listing fails is left out when another succeeded; when every one
 * fails, the first failure is the answer, so the picker says why instead of showing nothing.
 */
export async function listBitbucketRepositories(
	token: string,
	fetchImpl: BitbucketFetch = fetch,
): Promise<BitbucketRepositoriesResult> {
	const workspaces = await readPages(
		`${BITBUCKET_API}/user/workspaces?pagelen=${PAGE_LEN}`,
		token,
		"your workspaces",
		workspaceSlug,
		fetchImpl,
	);
	if (!workspaces.ok) return workspaces;
	const slugs = [...new Set(workspaces.rows)];
	if (slugs.length === 0) return { ok: true, repositories: [] };

	const listings = await Promise.all(
		slugs.map((slug) =>
			readPages(
				`${BITBUCKET_API}/repositories/${encodeURIComponent(slug)}?pagelen=${PAGE_LEN}&sort=-updated_on`,
				token,
				`the repositories of workspace "${slug}"`,
				toBitbucketRepository,
				fetchImpl,
			),
		),
	);
	const repositories: Repository[] = [];
	let firstFailure: PageFailure | null = null;
	for (const listing of listings) {
		if (listing.ok) repositories.push(...listing.rows);
		else firstFailure ??= listing;
	}
	// A token Bitbucket refuses is refused everywhere: say so even if another workspace answered.
	const authFailure = listings.find((l): l is PageFailure => !l.ok && l.authErrorCode !== undefined);
	if (authFailure) return authFailure;
	if (firstFailure && listings.every((l) => !l.ok)) return firstFailure;
	return { ok: true, repositories };
}
