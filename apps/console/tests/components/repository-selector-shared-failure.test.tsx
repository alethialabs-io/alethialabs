// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The canvas's repository selector reads its lists from the shared RepositoryProvider. A provider
// whose listing FAILED used to leave no trace there, so the selector showed "No repositories found
// for this account." while Bitbucket was refusing the request (production, 2026-12-25). The
// context now keeps the failure, and the selector shows its reason.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoryListFailure } from "@/components/design-project/repository-context";

/** The shared context this test hands the selector; each test sets its failures. */
interface SharedContext {
	linkedProviders: ("github" | "gitlab" | "bitbucket")[];
	reposByProvider: Record<string, never[]>;
	failuresByProvider: Record<string, RepositoryListFailure>;
	loadingProviders: boolean;
	loadingRepos: boolean;
	fetchRepos: () => Promise<void>;
}
const ctx = vi.hoisted((): { value: SharedContext } => ({
	value: {
		linkedProviders: ["bitbucket"],
		reposByProvider: {},
		failuresByProvider: {},
		loadingProviders: false,
		loadingRepos: false,
		fetchRepos: async () => {},
	},
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/auth/client", () => ({ authClient: { linkSocial: vi.fn() } }));
vi.mock("@/app/server/actions/identities", () => ({ getLinkedProviders: vi.fn(async () => ["bitbucket"]) }));
vi.mock("@/app/server/actions/git/repositories", () => ({ fetchRepositoriesByProvider: vi.fn() }));
vi.mock("@/components/design-project/repository-context", () => ({ useRepositoryContext: () => ctx.value }));

const { RepositorySelector } = await import("@/components/repository-selector");

beforeEach(() => {
	ctx.value.failuresByProvider = {};
	ctx.value.reposByProvider = {};
});

describe("RepositorySelector — a failed listing in the shared context", () => {
	it("shows Bitbucket's reason, not an empty account", async () => {
		const reason =
			'Bitbucket answered 403 while listing your workspaces: Your credentials lack one or more required privilege scopes.';
		ctx.value.failuresByProvider = { bitbucket: { error: reason } };
		render(<RepositorySelector value={undefined} onChange={vi.fn()} label="" />);
		expect(await screen.findByRole("alert")).toHaveTextContent(reason);
		expect(screen.queryByText("No repositories found for this account.")).toBeNull();
	});

	it("offers to reconnect when the link itself was refused", async () => {
		ctx.value.failuresByProvider = {
			bitbucket: { error: "expired", authErrorCode: "token_expired", authProvider: "bitbucket" },
		};
		render(<RepositorySelector value={undefined} onChange={vi.fn()} label="" />);
		expect(await screen.findByRole("button", { name: "Reconnect Bitbucket account" })).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Session expired — reconnect to continue");
	});
});
