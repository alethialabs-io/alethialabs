// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "install the GitHub App" notice a project shows while its GitHub repositories are read through
// the OAuth fallback (#7011): its wording, the repositories it names, and the install action.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/git/github-app/oauth-fallback", () => ({ projectGitHubReposOnOAuthFallback: vi.fn() }));
vi.mock("@/lib/git/github-app/credentials", () => ({
	GitHubAppNotConfiguredError: class extends Error {},
	loadAppCredentials: vi.fn(),
}));

const { GITHUB_APP_INSTALL_PATH, GitHubAppInstallNoticeView } = await import(
	"@/components/projects/github-app-install-notice"
);

describe("GitHubAppInstallNoticeView", () => {
	it("asks for the install and links to the install route", () => {
		render(<GitHubAppInstallNoticeView repos={["acme/apps"]} />);
		expect(screen.getByText("Install the Alethia Cloud GitHub App to keep repository access")).toBeTruthy();
		expect(screen.getByText(/acme\/apps/)).toBeTruthy();
		const action = screen.getByRole("link", { name: "Install the GitHub App" });
		expect(action.getAttribute("href")).toBe(GITHUB_APP_INSTALL_PATH);
		expect(GITHUB_APP_INSTALL_PATH).toBe("/api/git/github/install");
	});

	it("renders nothing when no repository uses the fallback", () => {
		const { container } = render(<GitHubAppInstallNoticeView repos={[]} />);
		expect(container.innerHTML).toBe("");
	});
});
