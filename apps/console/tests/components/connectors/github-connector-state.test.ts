// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub connector's one ladder (GIT-G3 canvas, "GitHub card · six states"): the words the card,
// the row and the sheet print, the Status facet bucket, whether its action is "Install app", and the
// notice the install callback's return shows.

import { describe, expect, it } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import {
	connectorState,
	GITHUB_APP_LABEL,
	githubAppInstallHref,
	githubConnectorState,
	offersGitHubAppInstall,
} from "@/components/connectors/connectors-query";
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

const notInstalled: GitHubAppState = { kind: "not_installed", oauthRepoFallback: true };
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

describe("githubConnectorState — the six card states", () => {
	it("1 · nothing yet: Not connected, and the action is Install app", () => {
		const row = github({ github_app: notInstalled });
		expect(connectorState(row)).toEqual({ health: "disconnected", label: "Not connected", destructive: false });
		expect(offersGitHubAppInstall(row)).toBe(true);
	});

	it("2 · linked before the app: says the App is missing, still offers Install app", () => {
		const row = github({ github_app: notInstalled, connected: true, token_health: "healthy" });
		expect(connectorState(row)).toEqual({
			health: "attention",
			label: GITHUB_APP_LABEL.linkedNotInstalled,
			destructive: false,
		});
		expect(offersGitHubAppInstall(row)).toBe(true);
	});

	it("2 · an expired link does not hide that the App is missing", () => {
		const row = github({ github_app: notInstalled, connected: true, token_health: "expired" });
		expect(connectorState(row).label).toBe(GITHUB_APP_LABEL.linkedNotInstalled);
	});

	it("3 · pending_owner: waiting, needs a human, no Install", () => {
		const row = github({ github_app: pending });
		expect(connectorState(row)).toEqual({ health: "attention", label: GITHUB_APP_LABEL.pendingOwner, destructive: false });
		expect(offersGitHubAppInstall(row)).toBe(false);
	});

	it("4 · active: Connected even when this person has no link of their own", () => {
		const row = github({ github_app: { kind: "installed", installations: [installation()] } });
		expect(connectorState(row)).toEqual({ health: "connected", label: "Connected", destructive: false });
	});

	it("4 · active with the person's own link expired: Needs reconnection, as on every git provider", () => {
		const row = github({
			github_app: { kind: "installed", installations: [installation()] },
			connected: true,
			token_health: "refresh_failed",
		});
		expect(connectorState(row).label).toBe("Needs reconnection");
	});

	it("5 · suspended: the label says what is wrong", () => {
		const row = github({ github_app: { kind: "installed", installations: [installation({ status: "suspended" })] } });
		expect(connectorState(row)).toEqual({ health: "attention", label: GITHUB_APP_LABEL.suspended, destructive: false });
	});

	it("6 · no App on this instance: unavailable unless a link from before keeps it connected", () => {
		expect(connectorState(github({ github_app: { kind: "not_configured" } })).health).toBe("unavailable");
		expect(connectorState(github({ github_app: { kind: "not_configured" }, connected: true })).health).toBe("connected");
		expect(offersGitHubAppInstall(github({ github_app: { kind: "not_configured" } }))).toBe(false);
	});

	it("leaves every other connector, and a GitHub row without github_app, to the generic ladder", () => {
		expect(githubConnectorState(github({}))).toBeNull();
		expect(githubConnectorState(github({ slug: "gitlab", github_app: notInstalled }))).toBeNull();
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
