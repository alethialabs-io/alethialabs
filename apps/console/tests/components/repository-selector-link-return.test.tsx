// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A GitLab or Bitbucket link started from the repository selector passes an `errorCallbackURL` back
// to the page it started on, so a failure in the OAuth round trip returns there with the reason
// (`?link_error=<provider>&error=<code>`) instead of on Better Auth's own error page. The selector
// says why once, in the connectors board's sentence, and takes the params off the address.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const linkSocial = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/auth/client", () => ({ authClient: { linkSocial } }));
vi.mock("@/app/server/actions/identities", () => ({ getLinkedProviders: vi.fn(async () => []) }));
vi.mock("@/app/server/actions/git/repositories", () => ({
	fetchRepositoriesByProvider: vi.fn(async () => ({ repositories: [] })),
}));
vi.mock("@/components/design-project/repository-context", () => ({ useRepositoryContext: () => null }));

const { RepositorySelector } = await import("@/components/repository-selector");

/** Renders the selector with no linked account and every provider enabled. */
function renderSelector() {
	return render(
		<RepositorySelector
			value={undefined}
			onChange={vi.fn()}
			label=""
			providerAvailability={{ github: true, gitlab: true, bitbucket: true }}
		/>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	window.history.replaceState({}, "", "/acme/~/new");
});

describe("RepositorySelector — a failed link's return", () => {
	it("passes an errorCallbackURL back to the page the link started on", async () => {
		linkSocial.mockResolvedValue({ error: null });
		window.history.replaceState({}, "", "/acme/~/new?x=1");
		const user = userEvent.setup();
		renderSelector();
		await user.click(await screen.findByRole("button", { name: /connect bitbucket/i }));
		const origin = window.location.origin;
		expect(linkSocial).toHaveBeenCalledWith({
			provider: "bitbucket",
			callbackURL: `${origin}/acme/~/new?x=1`,
			errorCallbackURL: `${origin}/acme/~/new?x=1&link_error=bitbucket`,
		});
	});

	it("says why once, in the board's sentence, and removes the params from the address", async () => {
		window.history.replaceState(
			{},
			"",
			"/acme/~/new?x=1&link_error=gitlab&error=access_denied&error_description=denied",
		);
		renderSelector();
		await screen.findByRole("button", { name: /connect gitlab/i });
		expect(toast.error).toHaveBeenCalledTimes(1);
		expect(toast.error).toHaveBeenCalledWith(
			"GitLab was not connected because access was declined. Connect again and choose Accept.",
			{ id: "git-link-return" },
		);
		expect(window.location.search).toBe("?x=1");
	});

	it("says nothing when the address reports no failed link", async () => {
		window.history.replaceState({}, "", "/acme/~/new?error=unrelated");
		renderSelector();
		await screen.findByRole("button", { name: /connect gitlab/i });
		expect(toast.error).not.toHaveBeenCalled();
		expect(window.location.search).toBe("?error=unrelated");
	});
});
