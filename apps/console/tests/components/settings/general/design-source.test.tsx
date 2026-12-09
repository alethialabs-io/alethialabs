// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-G7b (#6937), canvas section 7: Settings › General › "Where the design lives". A UI-managed
// project can start a switch to git; a waiting switch can be cancelled; a git-managed project can be
// taken back to the console by an owner, after a confirmation.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { switchView } from "@/components/settings/general/design-source-state";
import type { ManagementState } from "@/lib/management-mode/switch";
import type { DesignSourceSettings } from "@/lib/rpc/procedures/settings";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

const h = vi.hoisted(() => {
	const handlers: Record<string, FakeHandler> = {};
	const calls: FakeCall[] = [];
	return {
		handlers,
		calls,
		switchProjectToGit: vi.fn(),
		cancelProjectModeSwitch: vi.fn(),
		switchProjectToUi: vi.fn(),
		setRescanOnPush: vi.fn(),
	};
});
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/app/server/actions/git/management-mode", () => ({
	switchProjectToGit: h.switchProjectToGit,
	cancelProjectModeSwitch: h.cancelProjectModeSwitch,
	switchProjectToUi: h.switchProjectToUi,
	setRescanOnPush: h.setRescanOnPush,
}));

const { DesignSourceSection } = await import("@/components/settings/general/design-source");

const PROJECT = "5f0c1f3a-2b1e-4c6d-9a8b-7c6d5e4f3a2b";
const REPO = "7b2e3f5c-4d3a-4e8f-9c0d-1e2f3a4b5c6d";

/** A UI-managed project's management state, with `overrides`. */
function management(overrides: Partial<ManagementState> = {}): ManagementState {
	return {
		project_id: PROJECT,
		mode: "ui",
		repository: null,
		branch: null,
		path: null,
		last_synced_sha: null,
		switch: null,
		last_sync: null,
		...overrides,
	};
}

/** The section's read, with `overrides`. */
function settings(overrides: Partial<DesignSourceSettings> = {}): DesignSourceSettings {
	return {
		management: management(),
		repositories: [{ id: REPO, fullName: "acme/shop-infra", defaultBranch: "main" }],
		rescanOnPush: false,
		stagedChanges: 0,
		runningJobs: 0,
		switchRefusalText: null,
		canEdit: true,
		canLeaveGit: true,
		...overrides,
	};
}

/** The section, once its read has answered. */
async function renderSection(read: DesignSourceSettings) {
	h.handlers["settings.designSource"] = async () => read;
	const Wrapper = queryWrapper();
	render(
		<Wrapper>
			<DesignSourceSection projectId={PROJECT} orgSlug="acme" />
		</Wrapper>,
	);
	await screen.findByText("Pick one writer. The console, or a file in a repository that changes through pull requests.");
}

beforeEach(() => {
	vi.clearAllMocks();
	h.calls.length = 0;
});

describe("switchView", () => {
	it("is null with no switch, and for a git-managed project", () => {
		expect(switchView(management())).toBeNull();
		expect(switchView(management({ mode: "git", switch: { status: "awaiting_merge", pull_request_number: 12, reason: null } }))).toBeNull();
	});

	it("waiting for the merge: names the pull request and the file, and links it", () => {
		const view = switchView(
			management({
				repository: "acme/shop-infra",
				path: "alethia.yaml",
				switch: { status: "awaiting_merge", pull_request_number: 12, reason: null },
			}),
		);
		expect(view).toMatchObject({
			titleKey: "switching",
			sentenceKey: "awaitingMerge",
			refused: false,
			pullRequestUrl: "https://github.com/acme/shop-infra/pull/12",
		});
	});

	it("a first sync that planned a change stops the switch", () => {
		const view = switchView(management({ path: "alethia.yaml", switch: { status: "refused", pull_request_number: 12, reason: "plans_change" } }));
		expect(view).toMatchObject({ titleKey: "notSwitched", sentenceKey: "refused", refused: true });
	});
});

describe("Where the design lives", () => {
	it("in the console: choosing git shows the target, the checks, and opens the switch's pull request", async () => {
		h.switchProjectToGit.mockResolvedValue({ ok: true, data: management() });
		await renderSection(settings());
		const user = userEvent.setup();
		await user.click(screen.getByRole("radio", { name: /In git/ }));
		const form = screen.getByRole("form", { name: "Switch to git" });
		expect(within(form).getByText("The GitHub app can write to acme/shop-infra")).toBeInTheDocument();
		expect(within(form).getByText("Nothing is staged on the board")).toBeInTheDocument();
		await user.click(within(form).getByRole("button", { name: "Open pull request to switch" }));
		await waitFor(() =>
			expect(h.switchProjectToGit).toHaveBeenCalledWith({
				projectId: PROJECT,
				target: { repoRowId: REPO, branch: "main", path: "alethia.yaml" },
			}),
		);
	});

	it("staged changes block the switch, and the button says why", async () => {
		await renderSection(settings({ stagedChanges: 2 }));
		await userEvent.setup().click(screen.getByRole("radio", { name: /In git/ }));
		expect(screen.getByRole("button", { name: "Open pull request to switch" })).toBeDisabled();
		expect(screen.getAllByText("Changes are staged on the board: deploy or discard them first").length).toBeGreaterThan(0);
	});

	it("no repository the app can write: leads to Connectors › GitHub", async () => {
		await renderSection(settings({ repositories: [] }));
		await userEvent.setup().click(screen.getByRole("radio", { name: /In git/ }));
		expect(screen.getByRole("link", { name: "Open GitHub in Connectors" })).toHaveAttribute("href", "/acme/~/connectors?connect=github");
	});

	it("a waiting switch can be cancelled", async () => {
		h.cancelProjectModeSwitch.mockResolvedValue({ ok: true, data: { closed: "closed" } });
		await renderSection(
			settings({
				management: management({
					repository: "acme/shop-infra",
					branch: "main",
					path: "alethia.yaml",
					switch: { status: "awaiting_merge", pull_request_number: 12, reason: null },
				}),
			}),
		);
		expect(screen.getByTestId("design-source-switching")).toHaveAttribute("data-status", "awaiting_merge");
		expect(screen.getByRole("link", { name: "View #12 on GitHub" })).toHaveAttribute("href", "https://github.com/acme/shop-infra/pull/12");
		await userEvent.setup().click(screen.getByRole("button", { name: "Cancel the switch" }));
		await waitFor(() => expect(h.cancelProjectModeSwitch).toHaveBeenCalledWith({ projectId: PROJECT }));
	});

	it("in git: only an owner can go back to the console, and only after confirming", async () => {
		h.switchProjectToUi.mockResolvedValue({ ok: true, data: management() });
		const git = management({ mode: "git", repository: "acme/shop-infra", branch: "main", path: "alethia.yaml", last_synced_sha: "8d41b07ff0" });
		await renderSection(settings({ management: git }));
		expect(screen.getByText(/synced 8d41b07/)).toBeInTheDocument();
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Manage in the console" }));
		const dialog = await screen.findByRole("alertdialog");
		await user.click(within(dialog).getByRole("button", { name: "Manage in the console" }));
		await waitFor(() => expect(h.switchProjectToUi).toHaveBeenCalledWith({ projectId: PROJECT, confirm: true }));
	});

	it("in git, a viewer who is not an owner cannot start it", async () => {
		const git = management({ mode: "git", repository: "acme/shop-infra", branch: "main", path: "alethia.yaml" });
		await renderSection(settings({ management: git, canLeaveGit: false }));
		expect(screen.getByRole("button", { name: "Manage in the console" })).toBeDisabled();
	});

	it("re-scan on push is the project's own switch", async () => {
		h.setRescanOnPush.mockResolvedValue({ ok: true, data: { rescanOnPush: true } });
		const git = management({ mode: "git", repository: "acme/shop-infra", branch: "main", path: "alethia.yaml" });
		await renderSection(settings({ management: git }));
		await userEvent.setup().click(screen.getByRole("switch", { name: "Re-scan source repositories on push" }));
		await waitFor(() => expect(h.setRescanOnPush).toHaveBeenCalledWith({ projectId: PROJECT, enabled: true }));
	});
});
