// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub connector's App state (GIT-G3, #6936): which of the four states the org is in, and the
// link to an installation's settings on GitHub. Pure; the database read is exercised by the board's
// integration test.

import { describe, expect, it } from "vitest";
import {
	decideGitHubRepoReach,
	deriveGitHubAppState,
	type InstallationRow,
	installationManageUrl,
} from "@/lib/git/github-app/connector-state";
import type { GitHubInstallRequestView } from "@/lib/git/github-app/install-requests";

/** An installation row; `over` makes it the one a test needs. */
function row(over: Partial<InstallationRow>): InstallationRow {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		installation_id: "4242",
		account_login: "acme",
		account_type: "organization",
		repository_selection: "selected",
		status: "active",
		...over,
	};
}

const request: GitHubInstallRequestView = {
	id: "req-1",
	accountLogin: "acme",
	requesterLogin: "boris-gh",
	requestedBy: "user-1",
	createdAt: "2026-12-02T10:00:00.000Z",
	expiresAt: "2026-12-16T10:00:00.000Z",
};

const base = { appConfigured: true, installations: [], pendingRequest: null, viewerUserId: "user-1", oauthRepoFallback: true };

describe("installationManageUrl", () => {
	it("points an organization's installation at the organization's settings", () => {
		expect(installationManageUrl(row({}))).toBe("https://github.com/organizations/acme/settings/installations/4242");
	});

	it("points a personal account's installation at that person's settings", () => {
		expect(installationManageUrl(row({ account_type: "user", account_login: "boris-gh" }))).toBe(
			"https://github.com/settings/installations/4242",
		);
	});

	it("refuses an installation id that is not GitHub's numeric shape, so nothing raw reaches the URL", () => {
		expect(installationManageUrl(row({ installation_id: "42/../../evil" }))).toBeNull();
		expect(installationManageUrl(row({ installation_id: "" }))).toBeNull();
	});

	it("encodes the account login as one path segment", () => {
		expect(installationManageUrl(row({ account_login: "a/b" }))).toBe(
			"https://github.com/organizations/a%2Fb/settings/installations/4242",
		);
	});
});

describe("deriveGitHubAppState", () => {
	it("is not_configured with no App and nothing installed", () => {
		expect(deriveGitHubAppState({ ...base, appConfigured: false })).toEqual({ kind: "not_configured" });
	});

	it("is not_installed with an App and nothing installed, carrying the fallback switch", () => {
		expect(deriveGitHubAppState(base)).toEqual({ kind: "not_installed", oauthRepoFallback: true });
		expect(deriveGitHubAppState({ ...base, oauthRepoFallback: false })).toEqual({
			kind: "not_installed",
			oauthRepoFallback: false,
		});
	});

	it("is pending_owner while a request waits, and says whether the viewer made it", () => {
		expect(deriveGitHubAppState({ ...base, pendingRequest: request })).toEqual({
			kind: "pending_owner",
			request,
			requestedByViewer: true,
		});
		const other = deriveGitHubAppState({ ...base, pendingRequest: request, viewerUserId: "user-2" });
		expect(other.kind === "pending_owner" && other.requestedByViewer).toBe(false);
	});

	it("puts a live installation ahead of a pending request and of a missing App", () => {
		const state = deriveGitHubAppState({
			...base,
			appConfigured: false,
			pendingRequest: request,
			installations: [row({})],
		});
		expect(state.kind).toBe("installed");
	});

	it("lists active installations before suspended ones, keeping the read order within each", () => {
		const state = deriveGitHubAppState({
			...base,
			installations: [
				row({ id: "a", account_login: "first-suspended", status: "suspended" }),
				row({ id: "b", account_login: "active-one" }),
				row({ id: "c", account_login: "active-two", installation_id: "43" }),
			],
		});
		expect(state.kind === "installed" && state.installations.map((i) => i.accountLogin)).toEqual([
			"active-one",
			"active-two",
			"first-suspended",
		]);
	});

	it("reads removed and pending_owner rows as no installation", () => {
		const state = deriveGitHubAppState({
			...base,
			installations: [row({ status: "removed" }), row({ status: "pending_owner" })],
		});
		expect(state).toEqual({ kind: "not_installed", oauthRepoFallback: true });
	});

	it("drops a row whose installation id cannot make a link, rather than printing a broken one", () => {
		const state = deriveGitHubAppState({ ...base, installations: [row({ installation_id: "x" })] });
		expect(state.kind).toBe("not_installed");
	});
});

describe("decideGitHubRepoReach — the CLI attach refusal (GIT-G3)", () => {
	const hosts = { gitlabBaseUrl: "https://gitlab.com" };
	const reachBase = {
		repoUrl: "https://github.com/acme/billing",
		appConfigured: true,
		oauthRepoFallback: false,
		installations: [] as InstallationRow[],
		pendingRequest: null,
		covered: new Set<string>(),
		hosts,
	};

	it("asks nothing of a repository that is not on github.com, or of a console with no App", () => {
		expect(decideGitHubRepoReach({ ...reachBase, repoUrl: "https://gitlab.com/acme/billing" })).toEqual({ ok: true });
		expect(decideGitHubRepoReach({ ...reachBase, repoUrl: "oci://registry.example.com/acme/api" })).toEqual({ ok: true });
		expect(decideGitHubRepoReach({ ...reachBase, appConfigured: false })).toEqual({ ok: true });
	});

	it("allows a repository an active installation lists, comparing without regard to case", () => {
		expect(
			decideGitHubRepoReach({
				...reachBase,
				repoUrl: "https://github.com/Acme/Billing.git",
				installations: [row({})],
				covered: new Set(["acme/billing"]),
			}),
		).toEqual({ ok: true });
	});

	it("refuses one the active installation does not list, naming it, even while the OAuth fallback is on", () => {
		expect(
			decideGitHubRepoReach({ ...reachBase, oauthRepoFallback: true, installations: [row({})] }),
		).toEqual({ ok: false, reason: "not_covered", fullName: "acme/billing", accountLogin: "acme" });
	});

	it("allows anything with no installation while the OAuth fallback is on, as the run would", () => {
		expect(decideGitHubRepoReach({ ...reachBase, oauthRepoFallback: true })).toEqual({ ok: true });
	});

	it("names suspended, then a waiting request, then not installed, with the fallback off", () => {
		expect(decideGitHubRepoReach({ ...reachBase, installations: [row({ status: "suspended" })] })).toMatchObject({
			ok: false,
			reason: "suspended",
		});
		expect(decideGitHubRepoReach({ ...reachBase, pendingRequest: request })).toMatchObject({
			ok: false,
			reason: "pending_owner",
			accountLogin: "acme",
		});
		expect(decideGitHubRepoReach(reachBase)).toMatchObject({ ok: false, reason: "not_installed" });
	});
});
