// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The OAuth-token fallback for GitHub repository reads (#7011): which repositories of a project no
// App installation covers, so the project still reads them with an OAuth token and shows the
// install notice. The database is a stand-in keyed on the table each read selects from.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitInstallationRepos, projectRepositories, projectSourceRepos } from "@/lib/db/schema";

vi.mock("@/lib/config/auth", () => ({ getGitlabBaseUrl: () => "https://code.acme.example" }));

/** The rows each table's SELECT resolves to. */
let rowsByTable = new Map<unknown, unknown[]>();
/** How many times the installation table was read. */
let installationReads = 0;

/** A drizzle stand-in: `from(table)` picks the rows; `innerJoin` and `where` pass them through. */
const fakeDb = {
	select: () => ({
		from: (table: unknown) => {
			if (table === gitInstallationRepos) installationReads += 1;
			const rows = rowsByTable.get(table) ?? [];
			const chain = {
				innerJoin: () => chain,
				where: () => Promise.resolve(rows),
			};
			return chain;
		},
	}),
};
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb }));

const { githubOAuthRepoFallbackEnabled, projectGitHubReposOnOAuthFallback, uncoveredGitHubRepos } =
	await import("@/lib/git/github-app/oauth-fallback");

const HOSTS = { gitlabBaseUrl: "https://code.acme.example" };

beforeEach(() => {
	rowsByTable = new Map();
	installationReads = 0;
});

describe("githubOAuthRepoFallbackEnabled", () => {
	it("is on until the follow-up removes it", () => {
		expect(githubOAuthRepoFallbackEnabled()).toBe(true);
	});
});

describe("uncoveredGitHubRepos", () => {
	it("reports github.com repositories no installation lists, once each, without case", () => {
		const urls = [
			"https://github.com/Acme/Apps.git",
			"git@github.com:acme/apps.git",
			"https://github.com/acme/web",
			"https://github.com/acme/covered",
		];
		expect(uncoveredGitHubRepos(urls, new Set(["acme/covered"]), HOSTS)).toEqual(["acme/apps", "acme/web"]);
	});

	it.each([
		"https://bitbucket.org/acme/apps",
		"https://code.acme.example/acme/apps",
		"https://github.com.evil.io/acme/apps",
		"https://github.com/acme",
		"not a url",
	])("never reports %s", (url) => {
		expect(uncoveredGitHubRepos([url], new Set(), HOSTS)).toEqual([]);
	});
});

describe("projectGitHubReposOnOAuthFallback", () => {
	it("lists the apps repo and source repos no active installation of the org covers", async () => {
		rowsByTable.set(projectRepositories, [{ org_id: "org-1", url: "https://github.com/acme/apps" }]);
		rowsByTable.set(projectSourceRepos, [
			{ org_id: "org-1", url: "https://github.com/acme/web" },
			{ org_id: "org-1", url: "https://bitbucket.org/acme/api" },
		]);
		rowsByTable.set(gitInstallationRepos, [{ full_name: "Acme/Web" }]);
		expect(await projectGitHubReposOnOAuthFallback("proj-1")).toEqual(["acme/apps"]);
	});

	it("is empty when every GitHub repository is covered", async () => {
		rowsByTable.set(projectRepositories, [{ org_id: "org-1", url: "https://github.com/acme/apps" }]);
		rowsByTable.set(gitInstallationRepos, [{ full_name: "acme/apps" }]);
		expect(await projectGitHubReposOnOAuthFallback("proj-1")).toEqual([]);
	});

	it("does not read installations for a project with no GitHub repository", async () => {
		rowsByTable.set(projectRepositories, [{ org_id: "org-1", url: "https://bitbucket.org/acme/apps" }]);
		expect(await projectGitHubReposOnOAuthFallback("proj-1")).toEqual([]);
		expect(installationReads).toBe(0);
	});

	it("is empty for a project with no repositories", async () => {
		expect(await projectGitHubReposOnOAuthFallback("proj-1")).toEqual([]);
	});
});
