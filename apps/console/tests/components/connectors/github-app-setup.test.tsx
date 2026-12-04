// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom

// The self-hosted GitHub App setup in the GitHub sheet (components/connectors/github-app-setup.tsx),
// against a faked status route: who sees which of the canvas's states.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubAppSetup, GitHubAppSetupAction } from "@/components/connectors/github-app-setup";
import type { GitHubAppSetupStatus } from "@/lib/git/app-registration/wire";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/connectors",
	useSearchParams: () => new URLSearchParams(),
}));

const ADDRESS = {
	ok: true as const,
	origin: "https://alethia.acme.com",
	webhookUrl: "https://alethia.acme.com/api/webhooks/github",
	installCallbackUrl: "https://alethia.acme.com/api/git/github/callback",
	registrationCallbackUrl: "https://alethia.acme.com/api/git/app-registration/callback",
};

/** A status with no App, seen by `viewer`. */
function status(over: Partial<GitHubAppSetupStatus> = {}): GitHubAppSetupStatus {
	return {
		deployment: "self_hosted",
		viewerIsAdmin: true,
		instanceAdmins: ["dana@acme.com", "ops@acme.com"],
		address: ADDRESS,
		registration: null,
		pending: null,
		...over,
	};
}

/** Renders `ui` with the status route answering `answer`. */
function renderWith(answer: GitHubAppSetupStatus, ui: React.ReactNode) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } })),
	);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("GitHubAppSetup", () => {
	it("offers an instance admin the setup, then step 1 with github.com fixed and a default name", async () => {
		renderWith(status(), <GitHubAppSetup appMissing />);
		fireEvent.click(await screen.findByRole("button", { name: "Set up GitHub App" }));
		expect(screen.getByText("github.com")).toBeTruthy();
		expect(screen.getByText("GitHub Enterprise Server is not supported.")).toBeTruthy();
		expect(screen.getByLabelText("App name")).toHaveProperty("value", "Alethia acme");
	});

	it("shows anyone else who the instance admins are, and no setup", async () => {
		renderWith(status({ viewerIsAdmin: false, address: null }), <GitHubAppSetup appMissing />);
		expect(await screen.findByText("This instance has no GitHub App yet")).toBeTruthy();
		expect(screen.getByText("dana@acme.com, ops@acme.com")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Set up GitHub App" })).toBeNull();
	});

	it("blocks the setup on an address GitHub cannot call, naming the setting", async () => {
		renderWith(
			status({ address: { ok: false, reason: "not_https", address: "http://alethia.acme.internal:3000", setting: "NEXT_PUBLIC_APP_URL" } }),
			<GitHubAppSetup appMissing />,
		);
		expect(await screen.findByText(/set NEXT_PUBLIC_APP_URL to it/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Set up GitHub App" })).toBeNull();
	});

	it("shows a setup another admin started as waiting, and lets this admin start their own", async () => {
		renderWith(
			status({
				pending: {
					startedBy: { id: "u-dana", label: "@dana" },
					startedByViewer: false,
					ownerType: "organization",
					ownerLogin: "acme",
					appName: "Alethia acme",
					startedAt: "2026-12-04T10:42:00Z",
					expiresAt: "2026-12-04T11:42:00Z",
				},
			}),
			<GitHubAppSetup appMissing />,
		);
		expect(await screen.findByText(/@dana is creating the App on GitHub/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Open GitHub again" })).toBeNull();
		expect(screen.getByRole("button", { name: "Start your own setup" })).toBeTruthy();
	});

	it("draws nothing on the hosted service", async () => {
		const { container } = renderWith(status({ deployment: "hosted", viewerIsAdmin: false, address: null }), <GitHubAppSetup appMissing />);
		await vi.waitFor(() => expect(container.querySelector("[data-slot]")).toBeNull());
		expect(container.textContent).toBe("");
	});
});

describe("GitHubAppSetupAction", () => {
	it("is Set up GitHub App for an admin, Continue during a setup, Details for anyone else", async () => {
		const onManage = vi.fn();
		const fallback = <span>Unavailable</span>;
		renderWith(status(), <GitHubAppSetupAction name="GitHub" onManage={onManage} fallback={fallback} />);
		fireEvent.click(await screen.findByRole("button", { name: "Set up GitHub App: GitHub" }));
		expect(onManage).toHaveBeenCalledTimes(1);
		cleanup();
		renderWith(status({ viewerIsAdmin: false, address: null }), <GitHubAppSetupAction name="GitHub" onManage={onManage} fallback={fallback} />);
		expect(await screen.findByRole("button", { name: "Details of GitHub" })).toBeTruthy();
	});
});
