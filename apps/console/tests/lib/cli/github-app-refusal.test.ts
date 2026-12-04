// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI's refusal when the org's Alethia GitHub App cannot reach a repository (GIT-G3 canvas, "CLI
// and agents · one place to fix it"): every sentence names the repository or the org, and every next
// step links the GitHub connector. Pure text; the reads behind it are tested where they are decided.

import { describe, expect, it } from "vitest";
import { githubListRefusalText, githubRepoRefusalText } from "@/lib/cli/github-app-refusal";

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
		expect(githubListRefusalText({ kind: "not_installed", oauthRepoFallback: true }, target)).toEqual({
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
