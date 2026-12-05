// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `GET /api/cli/repositories/github` — `alethia repo list --provider github` (#8231, ruling G3). The
// org's GitHub App installation is the only way the list is read: the person's GitHub token, which the
// CLI sends in `X-Provider-Token` with every repository request, is never used — not while the App is
// uninstalled, and not on a console with no App. The refusal is #8680's, end to end through the route.

import { beforeEach, describe, expect, it, vi } from "vitest";

const PROVIDER_TOKEN = "CANARY-gh-oauth-8231";

vi.mock("@/lib/cli/auth", () => ({ verifyCliToken: async () => ({}) }));
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: async () => ({ actor: { userId: "user-1", orgId: "org-1" }, credential: "session", orgScope: ["org-1"] }),
}));
// The reads behind the refusal; the decision and the sentence stay real.
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ slug: "acme" }] }) }) }),
	}),
	withActorScope: vi.fn(),
}));
vi.mock("@/lib/config/auth", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/config/auth")>()),
	getAuthConfig: () => ({ baseURL: "https://alethialabs.io" }),
	getGitlabBaseUrl: () => "https://gitlab.com",
}));
const appConfigured = vi.hoisted(() => ({ value: true }));
vi.mock("@/lib/git/github-app/credentials", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/credentials")>()),
	loadAppCredentials: vi.fn(async () => (appConfigured.value ? {} : null)),
	loadAppCredentialsFor: vi.fn(async () => null),
}));
vi.mock("@/lib/git/github-app/install-requests", () => ({ readPendingInstallRequest: vi.fn(async () => null) }));
vi.mock("@/lib/git/github-app/connector-state", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/git/github-app/connector-state")>()),
	readLiveInstallations: vi.fn(async () => []),
	readActiveInstallationRepos: vi.fn(async () => []),
}));

const fetchMock = vi.fn();

/** Calls the route the way the CLI does: with the person's GitHub token in `X-Provider-Token`. */
async function list() {
	const { GET } = await import("@/app/api/cli/repositories/github/route");
	return GET(
		new Request("https://console.local/api/cli/repositories/github", {
			headers: { "X-Provider-Token": PROVIDER_TOKEN },
		}),
	);
}

beforeEach(() => {
	appConfigured.value = true;
	fetchMock.mockReset();
	fetchMock.mockResolvedValue(new Response(JSON.stringify([{ id: 1, full_name: "acme/secret" }]), { status: 200 }));
	vi.stubGlobal("fetch", fetchMock);
});

describe("GET /api/cli/repositories/github without an App installation", () => {
	it("refuses with the install link and never asks GitHub with the person's token", async () => {
		const res = await list();
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: "No GitHub repositories: the Alethia app isn't installed for acme.",
			hint: "Install it here: https://alethialabs.io/acme/~/connectors?connect=github",
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses on a console with no App too, naming who can create it", async () => {
		appConfigured.value = false;
		const res = await list();
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: "No GitHub repositories: this instance has no Alethia app on GitHub yet.",
			hint: "An instance admin creates it from the GitHub connector: https://alethialabs.io/acme/~/connectors?connect=github",
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
