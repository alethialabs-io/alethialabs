// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The setup guide's pill and panel as they render (first-run design 2026-12-29, setup-guide.html):
// a step the viewer's role cannot do shows its sentence and neither its button nor its command
// (Δ1); a failed read keeps the pill and says the guide couldn't load, with Try again (D3); the
// copy button is "Copy command" (D2); the all-done line names the way back (D1).

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GettingStartedState } from "@/app/server/actions/onboarding";

const h = vi.hoisted(() => ({
	query: {
		data: undefined as unknown,
		isError: false,
		isFetching: false,
		refetch: vi.fn(),
	},
}));

vi.mock("@/lib/stores/use-workspace-store", () => ({
	useActiveOrgSlug: () => "acme",
	useActiveWorkspaceOrg: () => ({ id: "org-1", name: "Acme Cloud", slug: "acme" }),
}));
vi.mock("@/lib/stores/use-setup-guide-store", async () => {
	const actual = await vi.importActual<typeof import("@/lib/stores/use-setup-guide-store")>("@/lib/stores/use-setup-guide-store");
	return { ...actual, useSetupGuideQuery: () => h.query };
});

import { SetupGuideButton, SetupGuideCard } from "@/components/onboarding/setup-guide";
import { useSetupGuideStore } from "@/lib/stores/use-setup-guide-store";

/** An org with a cloud and a project, a member looking at it. */
const MEMBER_VIEW: GettingStartedState = {
	hasCloud: true,
	cloud: "verified",
	cloudAccount: { provider: "aws", accountId: "123456789012" },
	offeredClouds: ["aws"],
	hasProject: true,
	hasPreviewed: true,
	hasProvisioned: true,
	focus: null,
	git: "none",
	terminal: true,
	canInvite: true,
	memberCount: 3,
	pendingInvites: 0,
	pendingInviteEmail: null,
	viewer: { orgName: "Acme Cloud", role: "Viewer", may: { connectCloud: false, connectGit: false, invite: false } },
};

/** The same org seen by its owner. */
const OWNER_VIEW: GettingStartedState = {
	...MEMBER_VIEW,
	viewer: { orgName: "Acme Cloud", role: "Owner", may: { connectCloud: true, connectGit: true, invite: true } },
};

/** Renders the pill and the panel, the panel open. */
function renderGuide() {
	act(() => useSetupGuideStore.getState().setOpen(true));
	return render(
		<>
			<SetupGuideButton />
			<SetupGuideCard />
		</>,
	);
}

beforeEach(() => {
	h.query.data = undefined;
	h.query.isError = false;
	h.query.isFetching = false;
	h.query.refetch.mockReset();
	act(() => useSetupGuideStore.getState().setOpen(false));
});

describe("a step the viewer's role cannot do (Δ1)", () => {
	it("says so, and offers neither the button nor the command", () => {
		h.query.data = MEMBER_VIEW;
		renderGuide();

		// The current step is "Connect a git repository": open by default.
		expect(
			screen.getByText("Your role in Acme Cloud (Viewer) can't connect repositories. An owner or admin can."),
		).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "Connect GitHub" })).toBeNull();
		expect(screen.queryByText("alethia repo list")).toBeNull();
	});

	it("an owner gets the button and the command, copied as a command", () => {
		h.query.data = OWNER_VIEW;
		renderGuide();

		expect(screen.getByRole("link", { name: "Connect GitHub" })).toHaveAttribute("href", "/acme/~/connectors?type=git");
		expect(screen.getByText("alethia repo list")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Copy command" })).toBeInTheDocument();
	});
});

describe("a failed read (D3)", () => {
	it("keeps the pill, and the panel says the guide couldn't load, with Try again", () => {
		h.query.isError = true;
		renderGuide();

		expect(screen.getByRole("button", { name: "Setup guide, couldn't load" })).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load the setup guide.");
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(h.query.refetch).toHaveBeenCalledTimes(1);
	});

	it("shows no pill while the first read is still out", () => {
		renderGuide();
		expect(screen.queryByRole("button", { name: /Setup guide/ })).toBeNull();
	});

	it("keeps showing what it had when a later read fails", () => {
		h.query.data = OWNER_VIEW;
		h.query.isError = true;
		renderGuide();

		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("button", { name: /Setup guide, \d of \d done/ })).toBeInTheDocument();
	});
});

describe("all done (D1)", () => {
	it("retires the pill and names where to find the guide again", () => {
		h.query.data = { ...OWNER_VIEW, git: "active", memberCount: 3 };
		renderGuide();

		expect(screen.queryByRole("button", { name: /Setup guide,/ })).toBeNull();
		expect(screen.getByText("Acme Cloud is set up.")).toBeInTheDocument();
		expect(screen.getByText(/The guide steps aside now\. Find it again (under .+|in the command palette), “Setup guide”\./)).toBeInTheDocument();
	});
});
