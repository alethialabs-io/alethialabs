// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins the shared GitHub App read token (GIT-G4; used by the runner's git-token route and the ArgoCD
// refresher's token route, #9423): which repository name a remote names,
// that only a repository our rows bind to the job's org is minted for, that the mint is read-only and
// for that one repository, and that a failed mint is reported as a failure, not as "not installed".

import { beforeEach, describe, expect, it, vi } from "vitest";

const mintTokenForBoundRepo = vi.fn();
vi.mock("@/lib/git/github-app/repo-token", () => ({
	mintTokenForBoundRepo: (req: unknown) => mintTokenForBoundRepo(req),
}));

/** The rows the bound-repository read resolves to. */
let boundRows: unknown[] = [];
/** A drizzle stand-in for the one select-join-where-orderBy-limit chain the module issues. */
const chain = {
	select: () => chain,
	from: () => chain,
	innerJoin: () => chain,
	where: () => chain,
	orderBy: () => chain,
	limit: () => Promise.resolve(boundRows),
};
vi.mock("@/lib/db", () => ({ getServiceDb: () => chain }));

const { githubRepoName, githubReadTokenForOrg } = await import(
	"@/lib/git/runtime-token"
);

beforeEach(() => {
	vi.clearAllMocks();
	boundRows = [];
});

describe("githubRepoName", () => {
	it.each([
		["https://github.com/acme/apps", { owner: "acme", name: "apps" }],
		["https://github.com/acme/apps.git", { owner: "acme", name: "apps" }],
		["https://github.com/acme/apps/", { owner: "acme", name: "apps" }],
		["ssh://git@github.com/acme/apps.git", { owner: "acme", name: "apps" }],
		["git@github.com:acme/apps.git", { owner: "acme", name: "apps" }],
	])("reads %s", (url, expected) => {
		expect(githubRepoName(url)).toEqual(expected);
	});

	it.each(["https://github.com/acme", "https://github.com/acme/apps/tree/main", "github.com", "https://github.com/acme/.git"])(
		"refuses %s, whose path is not exactly owner/name",
		(url) => {
			expect(githubRepoName(url)).toBeNull();
		},
	);
});

describe("githubReadTokenForOrg", () => {
	it("answers not_installed, and mints nothing, when no installation of the org lists the repo", async () => {
		const out = await githubReadTokenForOrg("org-1", "https://github.com/acme/apps");
		expect(out).toEqual({ kind: "not_installed" });
		expect(mintTokenForBoundRepo).not.toHaveBeenCalled();
	});

	it("mints a read-only token for exactly the bound repository", async () => {
		boundRows = [{ installation_id: "42", provider_repo_id: "9001" }];
		const expiresAt = new Date("2026-12-16T12:00:00Z");
		mintTokenForBoundRepo.mockResolvedValue({ ok: true, value: { token: "ghs_x", expiresAt } });
		const out = await githubReadTokenForOrg("org-1", "https://github.com/acme/apps.git");
		expect(out).toEqual({ kind: "token", token: "ghs_x", expiresAt });
		expect(mintTokenForBoundRepo).toHaveBeenCalledWith({
			orgId: "org-1",
			repo: { installationId: "42", repositoryId: "9001", owner: "acme", name: "apps" },
			contents: "read",
		});
	});

	it("reports a refused mint as failed, so the route does not fall back to the user token", async () => {
		boundRows = [{ installation_id: "42", provider_repo_id: "9001" }];
		mintTokenForBoundRepo.mockResolvedValue({ ok: false, reason: "permission_denied", message: "the installation is suspended" });
		const out = await githubReadTokenForOrg("org-1", "https://github.com/acme/apps");
		expect(out).toEqual({ kind: "failed", reason: "permission_denied", message: "the installation is suspended" });
	});

	it("never reads the database for a remote whose path is not owner/name", async () => {
		const out = await githubReadTokenForOrg("org-1", "https://github.com/acme");
		expect(out).toEqual({ kind: "not_installed" });
		expect(mintTokenForBoundRepo).not.toHaveBeenCalled();
	});
});
