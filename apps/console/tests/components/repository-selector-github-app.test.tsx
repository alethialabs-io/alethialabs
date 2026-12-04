// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create flow's repository selector with GitHub listed through the org's Alethia GitHub App
// (GIT-G3 canvas, "Repository selector · …" artboards): the install prompt, waiting for an owner,
// suspended, none granted, the installation's repositories, and the install callback's return.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchRepositoriesResult } from "@/app/server/actions/git/types";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/auth/client", () => ({ authClient: { linkSocial: vi.fn() } }));
vi.mock("@/app/server/actions/identities", () => ({ getLinkedProviders: vi.fn(async () => ["github"]) }));
vi.mock("@/app/server/actions/git/repositories", () => ({ fetchRepositoriesByProvider: vi.fn() }));
vi.mock("@/components/design-project/repository-context", () => ({ useRepositoryContext: () => null }));

const { RepositorySelector } = await import("@/components/repository-selector");
const { fetchRepositoriesByProvider } = await import("@/app/server/actions/git/repositories");

const MANAGE = "https://github.com/organizations/acme/settings/installations/4242";

/** Renders the selector with GitHub linked and the given listing. */
function renderWith(result: FetchRepositoriesResult) {
	vi.mocked(fetchRepositoriesByProvider).mockResolvedValue(result);
	return render(<RepositorySelector value={undefined} onChange={vi.fn()} label="" linkedProviders={["github"]} />);
}

beforeEach(() => {
	vi.clearAllMocks();
	window.history.replaceState({}, "", "/acme/~/new");
});

describe("RepositorySelector — GitHub through the Alethia app", () => {
	it("not installed: the row becomes the install prompt", async () => {
		renderWith({ repositories: [], githubApp: { kind: "not_installed", accountLogin: null, manageUrl: null } });
		expect(await screen.findByText("Install the Alethia app to list GitHub repositories")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Install on GitHub" })).toBeEnabled();
		expect(screen.queryByText("No repositories found for this account.")).toBeNull();
	});

	it("waiting for an owner: says so and offers nothing to click", async () => {
		renderWith({ repositories: [], githubApp: { kind: "pending_owner", accountLogin: "acme", manageUrl: null } });
		expect(await screen.findByText("Waiting for an owner of acme to approve the Alethia app")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Install on GitHub" })).toBeNull();
	});

	it("suspended: links to the installation on GitHub", async () => {
		renderWith({ repositories: [], githubApp: { kind: "suspended", accountLogin: "acme", manageUrl: MANAGE } });
		expect(await screen.findByText("The Alethia app is suspended on GitHub for acme")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Open on GitHub/ })).toHaveAttribute("href", MANAGE);
	});

	it("none granted: the list opens on the explanation and the Grant access link", async () => {
		const user = userEvent.setup();
		renderWith({ repositories: [], githubApp: { kind: "no_access", accountLogin: "acme", manageUrl: MANAGE } });
		const trigger = await screen.findByRole("button", { name: "Select repository..." });
		expect(trigger).toBeEnabled();
		await user.click(trigger);
		expect(await screen.findByText("The Alethia app can't see any repositories in acme yet")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Grant access on GitHub/ })).toHaveAttribute("href", MANAGE);
	});

	it("installed: lists the installation's repositories under its account, with Missing a repository?", async () => {
		const user = userEvent.setup();
		renderWith({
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
			githubApp: { kind: "installed", accountLogin: "acme", manageUrl: MANAGE },
		});
		await user.click(await screen.findByRole("button", { name: "Select repository..." }));
		expect(await screen.findByText("acme/shop-api")).toBeInTheDocument();
		expect(screen.getByText("acme · through the Alethia app")).toBeInTheDocument();
		expect(screen.getByText("Missing a repository?")).toBeInTheDocument();
	});
});

describe("RepositorySelector — the install callback's return", () => {
	it("says how the install ended once, and removes the param from the address", async () => {
		window.history.replaceState({}, "", "/acme/~/new?github_app=bound");
		renderWith({ repositories: [], githubApp: { kind: "no_access", accountLogin: "acme", manageUrl: MANAGE } });
		await screen.findByRole("button", { name: "Select repository..." });
		expect(toast.success).toHaveBeenCalledWith("The Alethia app is installed.", expect.objectContaining({ id: "github-app-return" }));
		expect(window.location.search).toBe("");
	});

	it("ignores a value that is not one of the callback's outcomes", async () => {
		window.history.replaceState({}, "", "/acme/~/new?github_app=%3Cscript%3E");
		renderWith({ repositories: [], githubApp: { kind: "not_installed", accountLogin: null, manageUrl: null } });
		await screen.findByText("Install the Alethia app to list GitHub repositories");
		expect(toast.success).not.toHaveBeenCalled();
		expect(toast.error).not.toHaveBeenCalled();
		expect(window.location.search).toBe("");
	});
});
