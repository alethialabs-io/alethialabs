// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inline repository list on the create page (CP-23..28): each way it can be empty says why and
// offers the one action that fills it, a listed repository imports with one press, and the scans a
// Hobby organization has left are said before anyone presses Import.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchRepositoriesResult, Repository } from "@/app/server/actions/git/types";

const fetchRepositoriesByProvider = vi.hoisted(() => vi.fn<(provider: string) => Promise<FetchRepositoriesResult>>());
// The read router, answered by the stand-in: the key is the provider, as the real read's is.
vi.mock("@/lib/rpc/client", () => ({
	orpc: {
		projects: {
			repositories: {
				queryOptions: ({ input }: { input: { provider: string } }) => ({
					queryKey: ["projects", "repositories", input.provider],
					queryFn: () => fetchRepositoriesByProvider(input.provider),
				}),
			},
		},
	},
}));
vi.mock("@/components/connectors/connectors-query", () => ({ githubAppInstallHref: (to: string) => `/install?to=${to}` }));

const { RepoPicker, matchRepositories, pickerProviders } = await import("@/components/create-project/repo-picker");

/** A listed GitHub repository. */
function repo(full: string, extra: Partial<Repository> = {}): Repository {
	return {
		id: full,
		name: full.split("/")[1] ?? full,
		full_name: full,
		url: `https://github.com/${full}`,
		private: false,
		default_branch: "main",
		provider: "github",
		...extra,
	};
}

const INSTALLED = { kind: "installed" as const, accountLogin: "acme", manageUrl: "https://github.com/settings/installations/1" };

/** Renders the picker with GitHub only; returns its callbacks. */
function renderPicker(options: { allowance?: { left: number; cap: number } | null; linked?: string[] } = {}) {
	const onImport = vi.fn();
	const onManualAdd = vi.fn();
	const onUseTemplate = vi.fn();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<RepoPicker
				providerAvailability={{ github: true, gitlab: true, bitbucket: false }}
				linkedProviders={options.linked ?? []}
				onImport={onImport}
				onManualAdd={onManualAdd}
				allowance={options.allowance ?? null}
				onUseTemplate={onUseTemplate}
				busy={false}
			/>
		</QueryClientProvider>,
	);
	return { onImport, onManualAdd, onUseTemplate };
}

beforeEach(() => {
	fetchRepositoriesByProvider.mockReset();
});

describe("RepoPicker — the list", () => {
	it("lists the app's repositories, each with its own Import on its default branch", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({
			repositories: [repo("acme/checkout", { private: true }), repo("acme/web", { default_branch: "trunk" })],
			githubApp: INSTALLED,
		});
		const user = userEvent.setup();
		const { onImport } = renderPicker();
		await user.click(await screen.findByRole("button", { name: "Import acme/web" }));
		expect(onImport).toHaveBeenCalledWith("https://github.com/acme/web", "trunk");
		expect(screen.getByLabelText("Private")).toBeInTheDocument();
		expect(screen.getByText("Each scan uses AI credits")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Adjust GitHub app access/ })).toHaveAttribute("href", INSTALLED.manageUrl);
		expect(fetchRepositoriesByProvider).toHaveBeenCalledWith("github");
	});

	it("says a search matched nothing, and that only the app's repositories are listed", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [repo("acme/checkout")], githubApp: INSTALLED });
		const user = userEvent.setup();
		renderPicker();
		await screen.findByRole("button", { name: "Import acme/checkout" });
		await user.type(screen.getByRole("searchbox", { name: "Search repositories" }), "billing");
		expect(screen.getByText("No repository matches “billing”")).toBeInTheDocument();
		expect(screen.getByText("Only repositories the GitHub app can read are listed.")).toBeInTheDocument();
	});

	it("ends a long list with End of list", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({
			repositories: Array.from({ length: 12 }, (_, i) => repo(`acme/service-${i}`)),
			githubApp: INSTALLED,
		});
		renderPicker();
		expect(await screen.findByText("End of list")).toBeInTheDocument();
	});
});

describe("RepoPicker — scans left", () => {
	it("says how many scans are left today on Hobby", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [repo("acme/checkout")], githubApp: INSTALLED });
		renderPicker({ allowance: { left: 2, cap: 3 } });
		expect(await screen.findByRole("button", { name: "Import acme/checkout" })).toBeEnabled();
		expect(screen.getByText("2 of 3 daily scans left on Hobby; each also uses AI credits")).toBeInTheDocument();
	});

	it("refuses Import up front when none are left, and offers a template", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [repo("acme/checkout")], githubApp: INSTALLED });
		const user = userEvent.setup();
		const { onUseTemplate } = renderPicker({ allowance: { left: 0, cap: 3 } });
		expect(await screen.findByRole("button", { name: "Import acme/checkout" })).toBeDisabled();
		expect(screen.getByText(/No scans left today on Hobby\. The next one is free at 00:00 UTC/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Use a template" }));
		expect(onUseTemplate).toHaveBeenCalledTimes(1);
	});
});

describe("RepoPicker — why it is empty", () => {
	it("asks for the GitHub app when it is not installed", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [], githubApp: { kind: "not_installed", accountLogin: null, manageUrl: null } });
		renderPicker();
		expect(await screen.findByText("Install the GitHub app to list your repositories")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Install the GitHub app" })).toBeInTheDocument();
	});

	it("says this console has no GitHub app, and offers the URL instead of a Retry that cannot work", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [], notConfigured: true, error: "no app" });
		renderPicker();
		expect(await screen.findByText("This instance has no GitHub app yet")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Enter a URL" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
	});

	it("says whose approval it waits for", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [], githubApp: { kind: "pending_owner", accountLogin: "acme", manageUrl: null } });
		renderPicker();
		expect(await screen.findByText("Waiting for an owner of acme to approve the app")).toBeInTheDocument();
	});

	it("sends an app installed with no repositories to choose some", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [], githubApp: { ...INSTALLED, kind: "no_access" } });
		renderPicker();
		expect(await screen.findByText("The app can't see any repositories in acme yet")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Choose repositories on GitHub/ })).toHaveAttribute("href", INSTALLED.manageUrl);
	});

	it("says a failed listing lost nothing, and tries again", async () => {
		fetchRepositoriesByProvider.mockResolvedValueOnce({ repositories: [], error: "upstream 503" });
		fetchRepositoriesByProvider.mockResolvedValueOnce({ repositories: [repo("acme/checkout")], githubApp: INSTALLED });
		const user = userEvent.setup();
		renderPicker();
		expect(await screen.findByText("Couldn't list the repositories")).toBeInTheDocument();
		expect(screen.queryByText(/upstream 503/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Import acme/checkout" })).toBeInTheDocument());
	});
});

describe("RepoPicker — a URL", () => {
	it("imports a typed https URL, and refuses anything else in place", async () => {
		fetchRepositoriesByProvider.mockResolvedValue({ repositories: [repo("acme/checkout")], githubApp: INSTALLED });
		const user = userEvent.setup();
		const { onManualAdd } = renderPicker();
		await screen.findByRole("button", { name: "Import acme/checkout" });
		await user.click(screen.getByRole("button", { name: "Enter a URL" }));
		const field = screen.getByRole("textbox", { name: "Repository URL" });
		await user.type(field, "http://example.com/a/b");
		await user.click(screen.getByRole("button", { name: "Import" }));
		expect(await screen.findByText("Use an https:// URL.")).toBeInTheDocument();
		await user.clear(field);
		await user.type(field, "https://gitlab.com/acme/api");
		await user.click(screen.getByRole("button", { name: "Import" }));
		await waitFor(() => expect(onManualAdd).toHaveBeenCalledWith("https://gitlab.com/acme/api"));
	});
});

describe("pickerProviders and matchRepositories", () => {
	it("offers GitHub through its app, and GitLab or Bitbucket only when offered and linked", () => {
		expect(pickerProviders({ github: true, gitlab: true, bitbucket: true }, ["gitlab"])).toEqual(["github", "gitlab"]);
		expect(pickerProviders({ github: false, gitlab: false, bitbucket: true }, ["gitlab"])).toEqual(["github"]);
	});

	it("offers GitHub whether or not this instance offers GitHub sign-in: the list comes from the app alone", () => {
		expect(pickerProviders({ github: false, gitlab: false, bitbucket: false }, [])).toEqual(["github"]);
		expect(pickerProviders({ github: false, gitlab: false, bitbucket: false }, undefined)).toEqual(["github"]);
	});

	it("matches the owner and the name, case-insensitively", () => {
		const list = [repo("acme/Checkout"), repo("other/web")];
		expect(matchRepositories(list, " acme ").map((r) => r.full_name)).toEqual(["acme/Checkout"]);
		expect(matchRepositories(list, "")).toHaveLength(2);
	});
});
