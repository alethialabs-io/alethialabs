// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The pure halves of the binding (lib/git/github-app/binding.ts) and of the token door
// (lib/git/github-app/repo-token.ts). Their database halves run against real Postgres in
// tests/integration/git-app-binding.test.ts.

import { describe, expect, it } from "vitest";
import type { GitInstallationStatus } from "@/lib/db/schema";
import { isBoundElsewhereViolation, ONE_ORG_PER_INSTALLATION_INDEX } from "@/lib/git/github-app/binding";
import { repoTokenRefusal } from "@/lib/git/github-app/repo-token";

describe("isBoundElsewhereViolation", () => {
	it("is the one-org-per-installation unique violation, by constraint name or by message", () => {
		expect(isBoundElsewhereViolation({ code: "23505", constraint_name: ONE_ORG_PER_INSTALLATION_INDEX })).toBe(true);
		const wrapped = new Error("insert failed", {
			cause: Object.assign(new Error(`duplicate key value violates unique constraint "${ONE_ORG_PER_INSTALLATION_INDEX}"`), {
				code: "23505",
			}),
		});
		expect(isBoundElsewhereViolation(wrapped)).toBe(true);
	});

	it("is not any other unique violation, nor any other error", () => {
		expect(isBoundElsewhereViolation({ code: "23505", constraint_name: "git_installation_repos_installation_repo_key" })).toBe(false);
		expect(isBoundElsewhereViolation({ code: "23503", constraint_name: ONE_ORG_PER_INSTALLATION_INDEX })).toBe(false);
		expect(isBoundElsewhereViolation(new Error("boom"))).toBe(false);
		expect(isBoundElsewhereViolation(null)).toBe(false);
	});
});

describe("repoTokenRefusal", () => {
	const listed = { removed_at: null };

	it("allows an active installation's listed repository", () => {
		expect(repoTokenRefusal({ status: "active" }, listed)).toBeNull();
	});

	it("refuses every installation status but active", () => {
		const notActive: GitInstallationStatus[] = ["pending_owner", "suspended", "removed"];
		for (const status of notActive) {
			expect(repoTokenRefusal({ status }, listed)).toBe(`the installation is ${status}`);
		}
	});

	it("refuses an installation not bound to the org, and a repository it does not or no longer lists", () => {
		expect(repoTokenRefusal(undefined, listed)).toMatch(/no installation/);
		expect(repoTokenRefusal({ status: "active" }, undefined)).toMatch(/does not list/);
		expect(repoTokenRefusal({ status: "active" }, { removed_at: new Date() })).toMatch(/removed/);
	});
});
