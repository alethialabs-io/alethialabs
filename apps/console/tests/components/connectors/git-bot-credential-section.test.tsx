// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom

// The GitLab and Bitbucket sheets' bot credential section (#9434): it lists the org's credentials with
// their state, removes one only after a confirmation (Cancel sends nothing — the registry's
// `connectors.git-bot-credential.remove` rests on this test), refuses an empty form under its fields,
// and sends exactly the provider's fields. GitLab offers a third kind, a dedicated bot user's personal
// access token (the gitlab.com Free path), with its own steps.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitBotCredentialSummary } from "@/lib/git/bot-token/store";

const h = vi.hoisted(() => ({
	saveGitBotCredential: vi.fn(),
	deleteGitBotCredential: vi.fn(),
}));

vi.mock("@/app/server/actions/git-bot-credentials", () => ({
	saveGitBotCredential: h.saveGitBotCredential,
	deleteGitBotCredential: h.deleteGitBotCredential,
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc({}).orpc };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { GitBotCredentialSection } from "@/components/connectors/git-bot-credential-section";

/** A saved GitLab group credential. */
function credential(over: Partial<GitBotCredentialSummary> = {}): GitBotCredentialSummary {
	return {
		id: "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10",
		provider: "gitlab",
		host: "gitlab.com",
		namespace: "acme/platform",
		kind: "gitlab_group_token",
		clientId: null,
		status: "active",
		lastError: null,
		tokenExpiresAt: "2026-12-31T00:00:00.000Z",
		rotatedAt: "2026-12-24T10:00:00.000Z",
		lastUsedAt: null,
		createdAt: "2026-12-24T10:00:00.000Z",
		...over,
	};
}

/** Renders the section under a fresh query client. */
function renderSection(provider: "gitlab" | "bitbucket", credentials: GitBotCredentialSummary[], denied: string | null = null) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<GitBotCredentialSection provider={provider} credentials={credentials} denied={denied} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	h.deleteGitBotCredential.mockResolvedValue({ ok: true, data: { id: "x" } });
	h.saveGitBotCredential.mockResolvedValue({ ok: true, data: credential() });
});

afterEach(() => {
	cleanup();
});

describe("GitBotCredentialSection", () => {
	it("lists a credential with its state and its last error", () => {
		renderSection("gitlab", [credential({ status: "revoked", lastError: "GitLab refused the token." })]);
		expect(screen.getByText("acme/platform")).toBeTruthy();
		expect(screen.getByText("Replace credential")).toBeTruthy();
		expect(screen.getByText("GitLab refused the token.")).toBeTruthy();
	});

	it("asks before removing, and Cancel sends nothing", async () => {
		renderSection("gitlab", [credential()]);
		fireEvent.click(screen.getByRole("button", { name: "Remove the credential for acme/platform" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog.textContent).toContain("Remove the bot credential?");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(h.deleteGitBotCredential).not.toHaveBeenCalled();
	});

	it("removes the credential once confirmed", async () => {
		renderSection("gitlab", [credential()]);
		fireEvent.click(screen.getByRole("button", { name: "Remove the credential for acme/platform" }));
		await screen.findByRole("alertdialog");
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() =>
			expect(h.deleteGitBotCredential).toHaveBeenCalledWith({ id: "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10" }),
		);
	});

	it("refuses an empty GitLab form under its fields, sending nothing", async () => {
		renderSection("gitlab", []);
		fireEvent.click(screen.getByRole("button", { name: "Save bot credential" }));
		expect(await screen.findByText("Enter the group or project path.")).toBeTruthy();
		expect(screen.getByText("Paste the access token.")).toBeTruthy();
		expect(h.saveGitBotCredential).not.toHaveBeenCalled();
	});

	it("names a bot user's personal token in its row", () => {
		renderSection("gitlab", [credential({ kind: "gitlab_personal_token" })]);
		expect(screen.getByText(/Bot user's personal access token/)).toBeTruthy();
	});

	it("says group and project tokens need Premium on gitlab.com, and points Free at a bot user", () => {
		renderSection("gitlab", []);
		expect(screen.getByText(/need GitLab Premium on gitlab\.com/)).toBeTruthy();
	});

	it("shows the bot user's steps and sends owner user for a bot user's token", async () => {
		renderSection("gitlab", []);
		fireEvent.click(screen.getByRole("button", { name: "Bot user" }));
		expect(await screen.findByText(/Create a separate GitLab account used only by Alethia/)).toBeTruthy();
		expect(screen.getByText(/Never use a person's own account/)).toBeTruthy();
		expect(screen.queryByText(/need GitLab Premium on gitlab\.com/)).toBeNull();
		fireEvent.change(screen.getByLabelText("Group or project path"), { target: { value: "acme/platform" } });
		fireEvent.change(screen.getByLabelText("Bot account's personal access token"), { target: { value: "glpat-x" } });
		fireEvent.click(screen.getByRole("button", { name: "Save bot credential" }));
		await waitFor(() =>
			expect(h.saveGitBotCredential).toHaveBeenCalledWith({
				provider: "gitlab",
				owner: "user",
				namespace: "acme/platform",
				token: "glpat-x",
			}),
		);
	});

	it("sends a Bitbucket consumer's three fields and nothing of GitLab's", async () => {
		renderSection("bitbucket", []);
		fireEvent.change(screen.getByLabelText("Workspace"), { target: { value: "acme" } });
		fireEvent.change(screen.getByLabelText("Consumer key"), { target: { value: "key" } });
		fireEvent.change(screen.getByLabelText("Consumer secret"), { target: { value: "secret" } });
		fireEvent.click(screen.getByRole("button", { name: "Save bot credential" }));
		await waitFor(() =>
			expect(h.saveGitBotCredential).toHaveBeenCalledWith({
				provider: "bitbucket",
				namespace: "acme",
				clientId: "key",
				clientSecret: "secret",
			}),
		);
	});

	it("walks Bitbucket's current OAuth clients screens, not the retired OAuth consumers ones", () => {
		renderSection("bitbucket", []);
		expect(screen.getByText(/Workspace settings → Apps and features → OAuth clients → Add client/)).toBeTruthy();
		expect(screen.getByText(/Turn on the client credentials grant/)).toBeTruthy();
		expect(screen.getByText(/Repositories → Read, and nothing else/)).toBeTruthy();
		expect(screen.queryByText(/OAuth consumers|Add consumer|private consumer/)).toBeNull();
	});
});
