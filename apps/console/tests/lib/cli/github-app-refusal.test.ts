// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI's refusal when the org's Alethia GitHub App cannot reach a repository (GIT-G3 canvas, "CLI
// and agents · one place to fix it"): every sentence names the repository or the org, and every next
// step links the GitHub connector. Pure text; the reads behind it are tested where they are decided.

import { beforeEach, describe, expect, it, vi } from "vitest";

// The reads behind the refusal: the App's configuration, the org's installations and request, the
// org's slug and the console's address. Each is the module's own boundary; the decisions stay real.
const slugRows = vi.hoisted(() => ({ rows: [] as { slug: string | null }[] }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => slugRows.rows }) }) }),
	}),
	withActorScope: vi.fn(),
}));
vi.mock("@/lib/config/auth", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/config/auth")>()),
	getAuthConfig: () => ({ baseURL: "https://alethialabs.io/" }),
	getGitlabBaseUrl: () => "https://gitlab.com",
}));
vi.mock("@/lib/git/github-app/credentials", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/credentials")>()),
	loadAppCredentials: vi.fn(async () => null),
	loadAppCredentialsFor: vi.fn(async () => null),
}));
vi.mock("@/lib/git/github-app/install-requests", () => ({ readPendingInstallRequest: vi.fn(async () => null) }));
vi.mock("@/lib/git/github-app/connector-state", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/connector-state")>()),
	readLiveInstallations: vi.fn(async () => []),
	readActiveInstallationRepos: vi.fn(async () => []),
	activeInstallationCovers: vi.fn(async () => false),
}));

import {
	cliGitHubRepositories,
	githubConnectorTarget,
	githubListRefusalText,
	githubRepoRefusal,
	githubRepoRefusalText,
	readGitHubRepoReach,
} from "@/lib/cli/github-app-refusal";
import {
	activeInstallationCovers,
	type InstallationRow,
	readActiveInstallationRepos,
	readLiveInstallations,
} from "@/lib/git/github-app/connector-state";
import { loadAppCredentials } from "@/lib/git/github-app/credentials";

const org = { userId: "user-1", orgId: "org-1" };
const personal = { userId: "user-1", orgId: "user-1" };
const active: InstallationRow = {
	id: "inst",
	installation_id: "4242",
	account_login: "acme",
	account_type: "organization",
	repository_selection: "selected",
	status: "active",
};

beforeEach(() => {
	vi.clearAllMocks();
	slugRows.rows = [{ slug: "acme" }];
	vi.mocked(loadAppCredentials).mockResolvedValue({} as never);
	vi.mocked(readLiveInstallations).mockResolvedValue([]);
	vi.mocked(readActiveInstallationRepos).mockResolvedValue([]);
	vi.mocked(activeInstallationCovers).mockResolvedValue(false);
});

describe("githubConnectorTarget", () => {
	it("links the org's GitHub connector by its slug", async () => {
		expect(await githubConnectorTarget(org)).toEqual({
			url: "https://alethialabs.io/acme/~/connectors?connect=github",
			orgLabel: "acme",
		});
	});

	it("uses ~ for the personal scope, without reading any organization", async () => {
		slugRows.rows = [{ slug: "never-read" }];
		expect(await githubConnectorTarget(personal)).toEqual({
			url: "https://alethialabs.io/~/~/connectors?connect=github",
			orgLabel: "your personal account",
		});
	});
});

describe("readGitHubRepoReach", () => {
	it("reads nothing for a repository that is not on github.com", async () => {
		expect(await readGitHubRepoReach(org, "https://gitlab.com/acme/billing")).toEqual({ ok: true });
		expect(readLiveInstallations).not.toHaveBeenCalled();
	});

	it("refuses a github.com repository the active installation does not list", async () => {
		vi.mocked(readLiveInstallations).mockResolvedValue([active]);
		expect(await readGitHubRepoReach(org, "https://github.com/acme/billing")).toEqual({
			ok: false,
			reason: "not_covered",
			fullName: "acme/billing",
			accountLogin: "acme",
		});
	});

	it("allows one it lists", async () => {
		vi.mocked(readLiveInstallations).mockResolvedValue([active]);
		vi.mocked(activeInstallationCovers).mockResolvedValue(true);
		expect(await readGitHubRepoReach(org, "https://github.com/acme/billing")).toEqual({ ok: true });
	});

	it("refuses a github.com repository when nothing is installed: there is no OAuth way in (#8231)", async () => {
		expect(await readGitHubRepoReach(org, "https://github.com/acme/billing")).toEqual({
			ok: false,
			reason: "not_installed",
			fullName: "acme/billing",
			accountLogin: null,
		});
	});
});

describe("cliGitHubRepositories", () => {
	it("refuses with 409 on a console with no App, naming who can create it (#8231)", async () => {
		vi.mocked(loadAppCredentials).mockResolvedValue(null);
		const res = await cliGitHubRepositories(org);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: "No GitHub repositories: this instance has no Alethia app on GitHub yet.",
			hint: "An instance admin creates it from the GitHub connector: https://alethialabs.io/acme/~/connectors?connect=github",
		});
	});

	it("lists the active installation's repositories", async () => {
		vi.mocked(readLiveInstallations).mockResolvedValue([active]);
		vi.mocked(readActiveInstallationRepos).mockResolvedValue([
			{ provider_repo_id: "77", full_name: "acme/shop-api", default_branch: "main", private: true },
		]);
		const res = await cliGitHubRepositories(org);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			repositories: [
				{
					id: "77",
					name: "shop-api",
					full_name: "acme/shop-api",
					url: "https://github.com/acme/shop-api",
					private: true,
					default_branch: "main",
					provider: "github",
				},
			],
		});
	});

	it("refuses with 409 and the connector link when nothing is installed", async () => {
		const res = await cliGitHubRepositories(org);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: "No GitHub repositories: the Alethia app isn't installed for acme.",
			hint: "Install it here: https://alethialabs.io/acme/~/connectors?connect=github",
		});
	});
});

describe("githubRepoRefusal", () => {
	it("is a 409 carrying the refusal's two lines", async () => {
		const res = githubRepoRefusal(
			{ ok: false, reason: "not_covered", fullName: "acme/billing", accountLogin: "acme" },
			"https://x/acme/~/connectors?connect=github",
		);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ error: "The Alethia app on GitHub can't see acme/billing." });
	});
});

const target = { url: "https://alethialabs.io/acme/~/connectors?connect=github", orgLabel: "acme" };

describe("githubRepoRefusalText — iac attach / chart attach --repo", () => {
	it("names the repository the installation does not list, and where to grant it", () => {
		expect(
			githubRepoRefusalText({ ok: false, reason: "not_covered", fullName: "acme/billing", accountLogin: "acme" }, target.url),
		).toEqual({
			error: "The Alethia app on GitHub can't see acme/billing.",
			hint: "Grant it access to acme/billing on GitHub, then run this again. Manage the app here: https://alethialabs.io/acme/~/connectors?connect=github",
		});
	});

	it("says the App is not installed, falling back to the repository's owner for the name", () => {
		const text = githubRepoRefusalText(
			{ ok: false, reason: "not_installed", fullName: "acme/billing", accountLogin: null },
			target.url,
		);
		expect(text.error).toBe("The Alethia app isn't installed on GitHub for acme, so it can't read acme/billing.");
		expect(text.hint).toContain(target.url);
	});

	it("links the connector from every refusal", () => {
		for (const reason of ["not_covered", "not_installed", "pending_owner", "suspended"] as const) {
			const text = githubRepoRefusalText({ ok: false, reason, fullName: "acme/billing", accountLogin: "acme" }, target.url);
			expect(text.hint).toContain(target.url);
			expect(text.error).toContain("acme");
		}
	});
});

describe("githubListRefusalText — repo list --provider github", () => {
	it("not installed: the canvas's sentence, with the install link", () => {
		expect(githubListRefusalText({ kind: "not_installed" }, target)).toEqual({
			error: "No GitHub repositories: the Alethia app isn't installed for acme.",
			hint: "Install it here: https://alethialabs.io/acme/~/connectors?connect=github",
		});
	});

	it("suspended: says who can fix it", () => {
		const text = githubListRefusalText(
			{
				kind: "installed",
				installations: [
					{
						id: "i",
						accountLogin: "acme-gh",
						accountType: "organization",
						repositorySelection: "all",
						status: "suspended",
						manageUrl: "https://github.com/organizations/acme-gh/settings/installations/1",
					},
				],
			},
			target,
		);
		expect(text.error).toBe("No GitHub repositories: the Alethia app is suspended on GitHub for acme-gh.");
		expect(text.hint).toBe(`Only an owner of acme-gh can unsuspend it. See it here: ${target.url}`);
	});
});
