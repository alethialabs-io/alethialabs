// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The org Activity feed's Export button before the workspace store has answered (#5864).
//
// `useEntitlement("activityExport")` is `null` on every first paint. It used to read as `false`, so
// an Enterprise org was first shown a DISABLED Export button titled "requires the Enterprise plan".
// The button is now absent while the entitlement is unknown and enabled once it is known to be held.
// Known NOT to be held, it is not drawn at all (2026-12-31 design, Δ5): the Streaming card above is
// the page's one upsell and names export. A reader (Δ4) is not shown it either; a role without the
// permission otherwise sees it disabled with the reason. Real hook, real store.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
	usePathname: () => "/acme/~/settings/activity",
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/query/use-projects-query", () => ({ useProjectsQuery: () => ({ data: [] }) }));
vi.mock("@/components/org/upgrade-org-sheet", () => ({ UpgradeOrgSheet: () => null }));
// The Activity feed opens the shell's ONE upgrade sheet (R6 F-31); the provider is the org layout's.
vi.mock("@/components/org/upgrade-sheet-provider", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/org/upgrade-sheet-provider")>()),
	useUpgradeSheet: () => ({ openUpgrade: vi.fn() }),
}));
// The member list (`members.list`) and the feed's pages (`activity.page`) are GET reads since #6129;
// `getActivityLog` stands for the page read and is called with the input of each page asked for.
const { getActivityLog } = vi.hoisted(() => ({
	getActivityLog: vi.fn(async (_input: unknown) => ({ rows: [], nextCursor: null, facets: null })),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"members.list": async () => [],
			"activity.page": (input) => getActivityLog(input),
		}).orpc,
	};
});
vi.mock("@/app/server/actions/activity", () => ({ getActivityExportCsv: vi.fn() }));
vi.mock("@/app/server/actions/workspace", () => ({
	getWorkspaceContext: vi.fn(),
	setActiveOrganization: vi.fn(),
}));

import { ActivityLog } from "@/components/settings/activity/activity-log";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { useActivityFilters } from "@/lib/stores/use-settings-filters";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";

/** The org-scoped feed, with the export permission granted by the page unless told otherwise. */
function renderFeed(props: { exportPermitted?: boolean; exportEntitled?: boolean; reader?: boolean } = {}): void {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={qc}>
			<ActivityLog exportPermitted {...props} />
		</QueryClientProvider>,
	);
}

/** The Export button, or null when it is not rendered. */
function exportButton(): HTMLElement | null {
	return screen.queryByRole("button", { name: /export csv/i });
}

/** Puts the store in the state `fetchWorkspace()` leaves it in once it has answered. */
function loadWorkspace(activityExport: boolean): void {
	act(() =>
		useWorkspaceStore.setState({ entitlements: { ...COMMUNITY_ENTITLEMENTS, activityExport } }),
	);
}

beforeEach(() => {
	sessionStorage.clear();
	useActivityFilters.getState().reset();
	useWorkspaceStore.setState({ entitlements: null });
});

describe("Activity export before the workspace store has loaded (#5864)", () => {
	it("renders no Export button while the entitlement is unknown", async () => {
		renderFeed();
		await waitFor(() => expect(getActivityLog).toHaveBeenCalled());
		expect(exportButton()).toBeNull();
		expect(screen.queryByTitle(/requires the Enterprise plan/i)).toBeNull();
	});

	it("enables Export once the store says the org is entitled", async () => {
		renderFeed();
		await waitFor(() => expect(getActivityLog).toHaveBeenCalled());
		loadWorkspace(true);
		const button = exportButton();
		expect(button).not.toBeNull();
		expect(button?.hasAttribute("disabled")).toBe(false);
	});

	it("draws no Export once the store says the org is not entitled (Δ5: one upsell per screen)", async () => {
		renderFeed();
		await waitFor(() => expect(getActivityLog).toHaveBeenCalled());
		loadWorkspace(false);
		expect(exportButton()).toBeNull();
		expect(screen.queryByText(/requires the Enterprise plan/i)).toBeNull();
	});

	it("draws no Export for a reader, even on a plan that has it (Δ4)", async () => {
		renderFeed({ exportPermitted: false, exportEntitled: true, reader: true });
		await waitFor(() => expect(getActivityLog).toHaveBeenCalled());
		expect(exportButton()).toBeNull();
	});

	it("disables Export with the role reason for anyone else without the permission", async () => {
		renderFeed({ exportPermitted: false, exportEntitled: true });
		await waitFor(() => expect(getActivityLog).toHaveBeenCalled());
		const button = exportButton();
		expect(button?.hasAttribute("disabled")).toBe(true);
		// The reason is the button's DESCRIPTION (DisabledReason, R6 E-09), not a `title` nobody can
		// hover on a disabled button.
		const describedBy = button?.getAttribute("aria-describedby") ?? "";
		const reason = describedBy
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent ?? "")
			.join(" ");
		expect(reason).toMatch(/does not include exporting/i);
	});
});
