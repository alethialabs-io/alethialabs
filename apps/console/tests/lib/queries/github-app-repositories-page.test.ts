// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Repositories the app can see" (#8719): the page builder behind the installed GitHub connector
// sheet's list. Three things are under test:
//
//  1. THE WALK. A stand-in database executes the rows pass the way Postgres would — the org's
//     active, not-removed repositories, ordered by (lower(full_name) COLLATE "C", id), strictly
//     after the cursor the builder RENDERED into its WHERE, at the LIMIT it rendered. Walking every
//     page must then yield each repository exactly once, in that order: no duplicate and no gap,
//     including across names that tie once folded and a page boundary that falls inside the tie.
//  2. THE SQL'S SHAPE: the ORDER BY, the limit + 1 read and the row-value cursor predicate.
//  3. THE USAGES: one read per kind for the whole page, grouped per project, matched by id or by
//     a URL spelling the repository's `owner/name` in any of the forms git accepts.

import { SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	gitInstallationRepos,
	projectAddons,
	projectIacSources,
	projectSourceRepos,
	projects,
} from "@/lib/db/schema";

const { withActorScope } = vi.hoisted(() => ({ withActorScope: vi.fn() }));
vi.mock("@/lib/db", () => ({ withActorScope, getServiceDb: vi.fn() }));
vi.mock("@/lib/git/configured-hosts", () => ({
	configuredGitProviderHosts: () => ({ gitlabBaseUrl: "https://gitlab.com" }),
}));

import { compareSortText, decodeKeysetTextCursor } from "@/lib/queries/keyset";
import { groupUsages, queryGitHubAppRepositoriesPage } from "@/lib/queries/github-app-repositories";

const ACTOR = { userId: "u-1", orgId: "org-1" };
const dialect = new PgDialect({ casing: "snake_case" });

/** A recorded call's SQL fragments, rendered as the database would receive them. */
function render(args: unknown[] | undefined) {
	return dialect.sqlToQuery(sql.join((args ?? []).filter((a): a is SQL => a instanceof SQL), sql`, `));
}

/** One installation repository, as the stand-in database holds it. */
interface Repo {
	id: string;
	fullName: string;
}

/** A uuid whose last hex digits are `n`, so ids order the way their numbers do. */
function uuid(n: number): string {
	return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** One recorded `select()` chain. */
interface Chain {
	table: unknown;
	calls: Map<string, unknown[]>;
}

/**
 * A stand-in `tx` whose rows pass (`from(gitInstallationRepos)`) EXECUTES against `universe` by
 * reading back what the builder rendered: the cursor's text and id from the WHERE's parameters, the
 * row count from LIMIT. The usage passes resolve to `usageRows` by their table.
 */
function fakeTx(universe: readonly Repo[], usageRows: Map<unknown, unknown[]> = new Map()) {
	const chains: Chain[] = [];
	const tx = {
		select() {
			const rec: Chain = { table: undefined, calls: new Map() };
			chains.push(rec);
			const chain: Record<string, unknown> = {};
			for (const method of ["from", "innerJoin", "where", "orderBy", "limit"]) {
				chain[method] = (...args: unknown[]) => {
					if (method === "from") rec.table = args[0];
					rec.calls.set(method, args);
					return chain;
				};
			}
			chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
				try {
					return Promise.resolve(execute(rec)).then(resolve, reject);
				} catch (e) {
					return Promise.reject(e).then(resolve, reject);
				}
			};
			return chain;
		},
	};

	/** What Postgres would answer for one chain. */
	function execute(rec: Chain): unknown[] {
		if (rec.table !== gitInstallationRepos) return usageRows.get(rec.table) ?? [];
		const where = render(rec.calls.get("where"));
		// org, 'active', then — only when a cursor is applied — its text and its id.
		const params = where.params;
		const cursor = params.length === 4 ? { text: String(params[2]), id: String(params[3]) } : undefined;
		if (params.length !== 2 && params.length !== 4) throw new Error(`unexpected WHERE params: ${JSON.stringify(params)}`);
		const limit = Number(rec.calls.get("limit")?.[0]);
		const keyed = universe.map((r) => ({ ...r, sortText: r.fullName.toLowerCase() }));
		keyed.sort((a, b) => compareSortText(a.sortText, b.sortText) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		const after = cursor
			? keyed.filter((k) => {
					const byText = compareSortText(k.sortText, cursor.text);
					return byText > 0 || (byText === 0 && k.id > cursor.id);
				})
			: keyed;
		return after.slice(0, limit).map((k) => ({
			id: k.id,
			fullName: k.fullName,
			private: true,
			defaultBranch: "main",
			sortText: k.sortText,
		}));
	}

	return { tx, chains };
}

/** Points the mocked `withActorScope` at a fresh stand-in. */
function useFake(universe: readonly Repo[], usageRows?: Map<unknown, unknown[]>) {
	const fake = fakeTx(universe, usageRows);
	withActorScope.mockImplementation((_actor: unknown, fn: (tx: unknown) => unknown) => fn(fake.tx));
	return fake;
}

/** Walks every page at `limit`, returning each page's ids. Bounded, so a cursor that loops fails. */
async function walk(limit: number): Promise<string[][]> {
	const pages: string[][] = [];
	let cursor: { text: string; id: string } | undefined;
	for (let i = 0; i < 50; i += 1) {
		const page = await queryGitHubAppRepositoriesPage(ACTOR, { limit, cursor });
		pages.push(page.rows.map((r) => r.id));
		if (page.nextCursor === null) return pages;
		const decoded = decodeKeysetTextCursor(page.nextCursor, "uuid");
		if (decoded === null) throw new Error("the builder minted a cursor its own schema refuses");
		cursor = decoded;
	}
	throw new Error("the walk did not end");
}

// Seven repositories, deliberately out of order, two pairs tying once folded ("Acme/Web" and
// "acme/web" on two installations; "acme/API" and "ACME/api"), and a name whose place is decided
// byte-wise ("acme/_infra": '_' is 0x5F, before every lower-case letter, so it sorts first).
const UNIVERSE: Repo[] = [
	{ id: uuid(7), fullName: "zeta/tools" },
	{ id: uuid(3), fullName: "acme/web" },
	{ id: uuid(1), fullName: "Acme/Web" },
	{ id: uuid(6), fullName: "acme/API" },
	{ id: uuid(2), fullName: "ACME/api" },
	{ id: uuid(5), fullName: "acme/_infra" },
	{ id: uuid(4), fullName: "beta/shop" },
];

/** The total order the list promises: folded name, then id. */
const EXPECTED = [uuid(5), uuid(2), uuid(6), uuid(1), uuid(3), uuid(4), uuid(7)];

beforeEach(() => {
	vi.clearAllMocks();
});

describe("queryGitHubAppRepositoriesPage — the keyset walk", () => {
	it.each([1, 2, 3, 4, 6, 7, 8, 100])("visits every repository exactly once, in order, at limit %i", async (limit) => {
		useFake(UNIVERSE);
		const pages = await walk(limit);
		const ids = pages.flat();
		expect(ids).toEqual(EXPECTED);
		expect(new Set(ids).size).toBe(ids.length);
		// Every page but the last is full, and the last is never empty unless the list is.
		for (const page of pages.slice(0, -1)) expect(page).toHaveLength(limit);
		expect(pages.at(-1)?.length).toBeGreaterThan(0);
	});

	it("is stable: walking twice gives the same pages", async () => {
		useFake(UNIVERSE);
		const first = await walk(2);
		useFake([...UNIVERSE].reverse());
		expect(await walk(2)).toEqual(first);
	});

	it("carries the LAST kept row's folded name and id, and says null at the end exactly", async () => {
		useFake(UNIVERSE);
		const page = await queryGitHubAppRepositoriesPage(ACTOR, { limit: 4 });
		expect(page.rows.map((r) => r.id)).toEqual(EXPECTED.slice(0, 4));
		expect(decodeKeysetTextCursor(page.nextCursor ?? "", "uuid")).toEqual({ text: "acme/web", id: uuid(1) });

		useFake(UNIVERSE);
		const whole = await queryGitHubAppRepositoriesPage(ACTOR, { limit: 7 });
		expect(whole.rows).toHaveLength(7);
		expect(whole.nextCursor).toBeNull();
	});
});

describe("queryGitHubAppRepositoriesPage — the SQL", () => {
	it("orders by lower(full_name) COLLATE \"C\", then id, ascending, and reads limit + 1", async () => {
		const { chains } = useFake(UNIVERSE);
		await queryGitHubAppRepositoriesPage(ACTOR, { limit: 2 });
		const rowsPass = chains[0];
		expect(render(rowsPass?.calls.get("orderBy")).sql).toBe(
			'lower("git_installation_repos"."full_name") collate "C" asc, "git_installation_repos"."id" asc',
		);
		expect(rowsPass?.calls.get("limit")).toEqual([3]);
	});

	it("scopes to the org's ACTIVE installations and repositories not removed", async () => {
		const { chains } = useFake([]);
		await queryGitHubAppRepositoriesPage(ACTOR, { limit: 2 });
		const where = render(chains[0]?.calls.get("where"));
		expect(where.sql).toContain('"git_installations"."org_id" = $1');
		expect(where.sql).toContain('"git_installations"."status" = $2');
		expect(where.sql).toContain('"git_installation_repos"."removed_at" is null');
		expect(where.params).toEqual(["org-1", "active"]);
		expect(withActorScope).toHaveBeenCalledWith(ACTOR, expect.any(Function));
	});

	it("applies the cursor as one row-value predicate, and answers a later page without the first-page fields", async () => {
		const { chains } = useFake(UNIVERSE);
		const page = await queryGitHubAppRepositoriesPage(ACTOR, { limit: 2, cursor: { text: "acme/web", id: uuid(1) } });
		expect(render(chains[0]?.calls.get("where")).sql).toContain(
			'(lower("git_installation_repos"."full_name") collate "C", "git_installation_repos"."id") > ($3::text collate "C", $4::uuid)',
		);
		expect(page.rows.map((r) => r.id)).toEqual([uuid(3), uuid(4)]);
		expect(page.universeEmpty).toBeNull();
		expect(page.facets).toBeNull();
	});

	it("says the universe is empty on a first page over nothing, and reads no usages", async () => {
		const { chains } = useFake([]);
		const page = await queryGitHubAppRepositoriesPage(ACTOR);
		expect(page.rows).toEqual([]);
		expect(page.universeEmpty).toBe(true);
		expect(chains).toHaveLength(1);
	});
});

describe("queryGitHubAppRepositoriesPage — usages", () => {
	const project = (n: number, name: string) => ({ projectId: `p-${n}`, projectName: name, projectSlug: name.toLowerCase() });

	it("reads each kind once for the whole page and names each project with every way it uses a repository", async () => {
		const usageRows = new Map<unknown, unknown[]>([
			[projects, [{ ...project(1, "Shop"), repoId: uuid(1) }]],
			[
				projectSourceRepos,
				[
					// By id, whatever the URL says.
					{ ...project(1, "Shop"), url: "https://github.com/someone/else", installationRepoId: uuid(1) },
					// By URL: ssh form, .git suffix and another case all name acme/API's row only.
					{ ...project(2, "Api"), url: "git@github.com:Acme/Api.git", installationRepoId: null },
					// A GitLab project of the same path names nothing.
					{ ...project(3, "Mirror"), url: "https://gitlab.com/acme/web", installationRepoId: null },
				],
			],
			[projectIacSources, [{ ...project(1, "Shop"), url: "https://github.com/acme/web.git" }]],
			[projectAddons, [{ ...project(4, "Billing"), url: "https://github.com/beta/shop" }]],
		]);
		const { chains } = useFake(
			[
				{ id: uuid(1), fullName: "Acme/Web" },
				{ id: uuid(6), fullName: "acme/API" },
				{ id: uuid(4), fullName: "beta/shop" },
				{ id: uuid(9), fullName: "nobody/uses-me" },
			],
			usageRows,
		);
		const page = await queryGitHubAppRepositoriesPage(ACTOR, { limit: 10 });
		expect(chains).toHaveLength(5);
		const byName = Object.fromEntries(page.rows.map((r) => [r.fullName, r.usages]));
		expect(byName["Acme/Web"]).toEqual([{ projectId: "p-1", projectName: "Shop", projectSlug: "shop", kinds: ["design", "source", "iac"] }]);
		expect(byName["acme/API"]).toEqual([{ projectId: "p-2", projectName: "Api", projectSlug: "api", kinds: ["source"] }]);
		expect(byName["beta/shop"]).toEqual([{ projectId: "p-4", projectName: "Billing", projectSlug: "billing", kinds: ["chart"] }]);
		expect(byName["nobody/uses-me"]).toEqual([]);
	});

	it("keeps the usage reads inside the org, and charts to BYO add-ons", async () => {
		const { chains } = useFake([{ id: uuid(1), fullName: "acme/web" }]);
		await queryGitHubAppRepositoriesPage(ACTOR, { limit: 10 });
		for (const chain of chains.slice(1)) expect(render(chain.calls.get("where")).params).toContain("org-1");
		const charts = chains.find((c) => c.table === projectAddons);
		expect(render(charts?.calls.get("where")).params).toContain("byo");
	});
});

describe("groupUsages", () => {
	it("lists projects by name, each kind once and in the fixed order", () => {
		const grouped = groupUsages([
			{ repoId: "r", projectId: "p2", projectName: "Zed", projectSlug: null, kind: "chart" },
			{ repoId: "r", projectId: "p1", projectName: "Alpha", projectSlug: "alpha", kind: "iac" },
			{ repoId: "r", projectId: "p1", projectName: "Alpha", projectSlug: "alpha", kind: "design" },
			{ repoId: "r", projectId: "p1", projectName: "Alpha", projectSlug: "alpha", kind: "design" },
		]);
		expect(grouped.get("r")).toEqual([
			{ projectId: "p1", projectName: "Alpha", projectSlug: "alpha", kinds: ["design", "iac"] },
			{ projectId: "p2", projectName: "Zed", projectSlug: null, kinds: ["chart"] },
		]);
	});
});
