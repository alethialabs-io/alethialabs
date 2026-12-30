// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Access for an org WITHOUT the `customRoles` feature that still holds grants it made
// while it had it. Adding a grant widens access and stays on the higher plan; revoking one only
// narrows it and works on any plan (lib/authz/access-write.ts). So the list stays, with a notice
// saying adding is on the higher plan, Add grant disabled with that reason, and a working Revoke.
// Drives the REAL `AccessManager`; only the network edges are mocked.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessGrantsPage } from "@/lib/queries/access-grants";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ replace: vi.fn() }),
	usePathname: () => "/acme/~/settings/access",
	useSearchParams: () => new URLSearchParams(""),
}));

const h = vi.hoisted(() => ({
	page: vi.fn<() => Promise<unknown>>(),
	revokeGrant: vi.fn(async (input: { id: string }) => ({ ok: true, data: { id: input.id } })),
	assignGrant: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/app/server/actions/grants", () => ({
	assignGrant: (input: unknown) => h.assignGrant(input),
	revokeGrant: (input: { id: string }) => h.revokeGrant(input),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"members.grants": async () => h.page(),
			"members.grantOptions": async () => ({
				principals: [],
				roles: [],
				permissions: [],
				resources: { project: [], runner: [], cloud_identity: [] },
			}),
		}).orpc,
	};
});
vi.mock("@/components/settings/enterprise-gate", () => ({ useEntitlement: () => false }));
vi.mock("@/components/settings/upgrade/feature-upsell", () => ({
	FeatureUpsell: () => <div>Fine-grained access upsell</div>,
}));

import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import { AccessManager } from "@/components/settings/access/access-manager";
import { useAccessFilters } from "@/lib/stores/use-settings-filters";

const UPSELL = "Fine-grained access upsell";

/** The org's one remaining grant, made while it had the feature. */
const PAGE: AccessGrantsPage = {
	rows: [
		{
			id: "g1",
			principalType: "user",
			principalId: "u1",
			principalLabel: "Ada Lovelace",
			effect: "allow",
			roleName: "viewer",
			permissionKey: null,
			resourceType: "org",
			resourceId: null,
			createdAt: "2026-01-01T00:00:00.000Z",
			asOf: "2026-01-02T00:00:00.000Z",
		},
	],
	nextCursor: null,
	facets: { scopes: [], roles: [], effects: [] },
	universeEmpty: false,
};

/** The manager as the route renders it for an org without the feature. */
function tree(canManage?: boolean): ReactNode {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return (
		<QueryClientProvider client={qc}>
			<AccessManager customRoles={false} canManage={canManage} />
		</QueryClientProvider>
	);
}

/** The text of every element `el`'s `aria-describedby` names. */
function description(el: HTMLElement): string {
	return (el.getAttribute("aria-describedby") ?? "")
		.split(" ")
		.map((id) => document.getElementById(id)?.textContent ?? "")
		.join(" ");
}

beforeEach(() => {
	sessionStorage.clear();
	useAccessFilters.getState().reset();
	h.page.mockReset();
	h.page.mockResolvedValue(PAGE);
	h.revokeGrant.mockClear();
});

describe("Settings · Access without the customRoles feature", () => {
	it("lists the grants the org still holds, with a notice that adding is on the higher plan", async () => {
		render(tree(true));
		expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
		expect(screen.getByText(/Adding grants is available on the .+ plan\. The grants below keep working/)).toBeInTheDocument();
		expect(screen.queryByText(UPSELL)).toBeNull();
	});

	it("disables Add grant with the plan as its reason", async () => {
		render(tree(true));
		const add = await screen.findByRole("button", { name: /add grant/i });
		expect(add).toBeDisabled();
		expect(description(add)).toMatch(/Adding grants is available on the .+ plan\./);
	});

	it("revokes a grant: the row menu's Revoke is live and the confirmation sends the revoke", async () => {
		const user = userEvent.setup();
		render(tree(true));
		await user.click(await screen.findByRole("button", { name: "Manage grant for Ada Lovelace" }));
		const revoke = await screen.findByRole("menuitem", { name: "Revoke access" });
		expect(revoke).not.toHaveAttribute("aria-disabled", "true");
		await user.click(revoke);
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("Revoke Viewer from Ada Lovelace?");
		await user.click(within(dialog).getByRole("button", { name: "Revoke access" }));
		await waitFor(() => expect(h.revokeGrant).toHaveBeenCalledWith({ id: "g1" }));
	});

	it("still disables Revoke, saying why, for a viewer who may not manage members", async () => {
		const user = userEvent.setup();
		render(tree(false));
		await user.click(await screen.findByRole("button", { name: "Manage grant for Ada Lovelace" }));
		const revoke = await screen.findByRole("menuitem", { name: /Revoke access/ });
		expect(revoke).toHaveAttribute("aria-disabled", "true");
		expect(revoke).toHaveTextContent(MANAGE_DENIED_REASON);
	});

	it("shows the upsell, and no list, when the org holds no grants", async () => {
		h.page.mockResolvedValue({ ...PAGE, rows: [], universeEmpty: true });
		render(tree(true));
		await waitFor(() => expect(h.page).toHaveBeenCalled());
		expect(await screen.findByText(UPSELL)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /add grant/i })).toBeNull();
		expect(screen.queryByText(/Adding grants is available/)).toBeNull();
	});
});
