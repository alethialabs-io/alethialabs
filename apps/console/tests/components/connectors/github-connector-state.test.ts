// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub connector's states (GIT-G3 canvas, "GitHub card · six states"), as the Connectors page's
// rows say them since the 2026-12-26 redesign: which rows GitHub contributes, the state each row
// carries (none when healthy), whether its action is "Install app", and the notice the install
// callback's return shows.

import { describe, expect, it } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { buildConnectionRows } from "@/components/connectors/connections";
import { githubAppInstallHref, offersGitHubAppInstall } from "@/components/connectors/connectors-query";
import { githubAppNotice, parseGitHubAppReturn } from "@/components/connectors/github-app-notice";
import type { GitHubAppInstallationView, GitHubAppState } from "@/lib/git/github-app/connector-state";

/** The GitHub catalog row; `over` sets its link and App state. */
function github(over: Partial<ConnectorWithConnection>): ConnectorWithConnection {
	return {
		id: "c-github",
		slug: "github",
		name: "GitHub",
		description: "Repositories, pull requests and checks for git-managed projects.",
		category: "git",
		auth_method: "oauth",
		organization: "GitHub",
		icon_url: "/icons/github.svg",
		docs_url: null,
		support_url: null,
		privacy_url: null,
		status: "active",
		sort_order: 0,
		created_at: null,
		updated_at: null,
		connected: false,
		connection_details: null,
		group: "source",
		...over,
	};
}

const installation = (over: Partial<GitHubAppInstallationView> = {}): GitHubAppInstallationView => ({
	id: "i-1",
	accountLogin: "acme",
	accountType: "organization",
	repositorySelection: "selected",
	status: "active",
	manageUrl: "https://github.com/organizations/acme/settings/installations/4242",
	...over,
});

const notInstalled: GitHubAppState = { kind: "not_installed" };
const pending: GitHubAppState = {
	kind: "pending_owner",
	requestedByViewer: true,
	request: {
		id: "r",
		accountLogin: "acme",
		requesterLogin: "boris-gh",
		requestedBy: "u",
		createdAt: "2026-12-02T10:00:00.000Z",
		expiresAt: "2026-12-16T10:00:00.000Z",
	},
};

/** The rows GitHub contributes, as [id, identifier, state]. */
function rows(row: ConnectorWithConnection): [string, string | null, string][] {
	return buildConnectionRows({ integrations: [row], agents: [], agentAccessEnabled: true }).map((r) => [
		r.id,
		r.identifier,
		r.state,
	]);
}

describe("GitHub's rows — the six states", () => {
	it("1 · nothing yet: no row (the picker offers Install app)", () => {
		const row = github({ github_app: notInstalled });
		expect(rows(row)).toEqual([]);
		expect(offersGitHubAppInstall(row)).toBe(true);
	});

	it("2 · linked before the app: the person's link, saying the App is not installed", () => {
		const row = github({ github_app: notInstalled, connected: true });
		expect(rows(row)).toEqual([["git:github", "github.com", "not_installed"]]);
		expect(offersGitHubAppInstall(row)).toBe(true);
	});

	it("2 · an expired link does not hide that the App is missing", () => {
		expect(rows(github({ github_app: notInstalled, connected: true, token_health: "expired" }))).toEqual([
			["git:github", "github.com", "not_installed"],
		]);
	});

	it("3 · pending_owner: waiting on a GitHub owner, named by the account it was asked on", () => {
		expect(rows(github({ github_app: pending }))).toEqual([["github:pending", "acme", "pending_owner"]]);
	});

	it("4 · active: healthy (no state) even when this person has no link of their own", () => {
		expect(rows(github({ github_app: { kind: "installed", installations: [installation()] } }))).toEqual([
			["github:i-1", "acme", "ok"],
		]);
	});

	it("4 · active with the person's own link expired: Needs reconnection, as on every git provider", () => {
		const row = github({
			github_app: { kind: "installed", installations: [installation()] },
			connected: true,
			token_health: "refresh_failed",
		});
		expect(rows(row)).toEqual([["github:i-1", "acme", "expired"]]);
	});

	it("5 · suspended: the row says what is wrong", () => {
		const row = github({ github_app: { kind: "installed", installations: [installation({ status: "suspended" })] } });
		expect(rows(row)).toEqual([["github:i-1", "acme", "suspended"]]);
	});

	it("6 · no App on this instance: a link from before is a plain git link; no link, no row", () => {
		expect(rows(github({ github_app: { kind: "not_configured" } }))).toEqual([]);
		expect(rows(github({ github_app: { kind: "not_configured" }, connected: true }))).toEqual([["git:github", "github.com", "ok"]]);
		expect(offersGitHubAppInstall(github({ github_app: { kind: "not_configured" } }))).toBe(false);
	});
});

describe("githubAppInstallHref", () => {
	it("starts the console's install route with the return path encoded as one value", () => {
		expect(githubAppInstallHref("/acme/~/connectors")).toBe("/api/git/github/install?return_to=%2Facme%2F~%2Fconnectors");
	});
});

describe("the install callback's return notice", () => {
	it("reads only the callback's own outcomes from the URL", () => {
		expect(parseGitHubAppReturn("bound")).toBe("bound");
		expect(parseGitHubAppReturn("forbidden")).toBe("forbidden");
		expect(parseGitHubAppReturn("<script>")).toBeNull();
		expect(parseGitHubAppReturn(null)).toBeNull();
	});

	it("names the account when it is known, and stays a sentence when it is not", () => {
		expect(githubAppNotice("bound", { accountLogin: "acme", orgName: "acme" }).sentence).toBe(
			"The Alethia app is installed on acme.",
		);
		expect(githubAppNotice("bound", { orgName: "acme" }).sentence).toBe("The Alethia app is installed.");
		expect(githubAppNotice("pending_owner", { accountLogin: "acme", orgName: "acme" }).sentence).toBe(
			"Sent to acme's owners. The GitHub card says when they approve.",
		);
	});

	it("offers Try again only where trying again can work", () => {
		expect(githubAppNotice("github_unavailable", { orgName: "acme" })).toMatchObject({ tone: "error", retry: true });
		expect(githubAppNotice("bound_to_another_org", { orgName: "acme" }).retry).toBe(false);
		expect(githubAppNotice("forbidden", { orgName: "acme" }).sentence).toBe(
			"You can't add connections in acme. Someone who manages connectors can install it.",
		);
	});
});
