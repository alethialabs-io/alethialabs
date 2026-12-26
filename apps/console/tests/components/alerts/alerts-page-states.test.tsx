// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6125 — the Alerts page reads its settings over `alerts.settings`, and each answer is its own render
// (RUBRIC B4): the page — Open now over the routing map, and nothing else; the no-access notice for a
// FORBIDDEN refusal; a region error with a retry for a failure; the upsell when the plan no longer
// includes alerting. The route prefetches the settings, so these are what a tab sees when a permission
// or a plan changes under it. And with the reads in the cache — as the route's prefetch hands them
// over — the page paints its rows with no read issued on mount (B1).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler>, calls: [] as FakeCall[] }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/server/actions/alerts", () =>
	Object.fromEntries(
		[
			"acknowledgeAlerts",
			"addChannel",
			"createPolicy",
			"deleteChannel",
			"deletePolicy",
			"reopenAlerts",
			"resolveAlerts",
			"retryDelivery",
			"rotateChannelSecret",
			"setChannelEnabled",
			"snoozeAlerts",
			"togglePolicy",
			"updateChannel",
			"updatePolicy",
			"verifyChannel",
		].map((name) => [name, vi.fn()]),
	),
);
vi.mock("@/components/settings/upgrade/feature-upsell", () => ({
	FeatureUpsell: ({ feature }: { feature: string }) => <div>upsell:{feature}</div>,
}));

import { ORPCError } from "@orpc/client";
import { AlertsPage } from "@/components/alerts/alerts-page";

const SETTINGS = {
	alerting: true,
	advancedAlerting: false,
	canManage: false,
	canRespond: false,
	encryptionConfigured: true,
	categories: [],
	conditionOptions: { projects: [], environments: [], jobTypes: [], resourceTypes: [], actions: [] },
};

/** An empty configuration list (policies, channels): the org holds none. */
const EMPTY_PAGE = { rows: [], universeEmpty: true, facets: { status: [], kinds: [], channels: [], types: [] } };

const NO_ROUTING = { openBySignal: [], failing: [], noisyRuleIds: [] };
const NO_OPEN_ALERTS = { rows: [], nextCursor: null, facets: { severity: [], project: [], signal: [] }, universeEmpty: true };

/** Renders the hub over a fresh client; `seed` puts answers in the cache first, as the prefetch does. */
function renderHub(seed?: (client: QueryClient) => void) {
	// The console's own staleTime (lib/query/client.ts): fresh prefetched data is not refetched on mount.
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
	seed?.(client);
	function Wrapper({ children }: { children: ReactNode }) {
		return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	}
	return render(<AlertsPage />, { wrapper: Wrapper });
}

/** The dotted procedure paths the hub READ (a cache hit reads nothing). */
function readPaths(): string[] {
	return h.calls.map((c) => c.path);
}

// The routing map's "show the open alerts" scroll: jsdom has none, and it is not under test here.
Element.prototype.scrollIntoView = () => {};

beforeEach(() => {
	h.calls.length = 0;
	h.handlers["alerts.settings"] = async () => SETTINGS;
	h.handlers["alerts.policies"] = async () => EMPTY_PAGE;
	h.handlers["alerts.channels"] = async () => EMPTY_PAGE;
	h.handlers["alerts.open"] = async () => NO_OPEN_ALERTS;
	h.handlers["alerts.routing"] = async () => NO_ROUTING;
	h.handlers["alerts.ruleStats"] = async () => [];
});

describe("AlertsPage — the settings read's four answers", () => {
	it("answered: Open now over the routing map, and no other section", async () => {
		renderHub();
		expect(await screen.findByText("Nothing is watching yet")).toBeInTheDocument();
		expect(screen.getByRole("heading", { level: 2, name: "Open now" })).toBeInTheDocument();
		expect(screen.getByRole("heading", { level: 2, name: "How you get told" })).toBeInTheDocument();
		// The old stacked sections are gone: no Policies, Channels or Activity heading, and no ledger read.
		for (const name of ["Policies", "Channels", "Activity"]) {
			expect(screen.queryByRole("heading", { name })).toBeNull();
		}
		expect(readPaths()).not.toContain("alerts.deliveries");
	});

	it("forbidden: the no-access notice — not an error, not empty", async () => {
		h.handlers["alerts.settings"] = async () => {
			throw new ORPCError("FORBIDDEN", { defined: true });
		};
		renderHub();
		expect(await screen.findByText("You don't have access to alerts")).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load alerts")).toBeNull();
		expect(screen.queryByText("Nothing is watching yet")).toBeNull();
	});

	it("failed: a region error with a retry — not the no-access notice, not empty", async () => {
		h.handlers["alerts.settings"] = async () => {
			throw new Error("boom");
		};
		renderHub();
		expect(await screen.findByText("Couldn't load alerts")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
		expect(screen.queryByText("You don't have access to alerts")).toBeNull();
		expect(screen.queryByText("Nothing is watching yet")).toBeNull();
	});

	it("plan gone: the upsell", async () => {
		h.handlers["alerts.settings"] = async () => ({ ...SETTINGS, alerting: false });
		renderHub();
		expect(await screen.findByText("upsell:alerting")).toBeInTheDocument();
	});

	it("pending: the page's skeleton, and no section's empty copy", () => {
		h.handlers["alerts.settings"] = () => new Promise(() => {});
		const { container } = renderHub();
		expect(container.querySelector('[data-slot="alerts-panel-skeleton"]')).not.toBeNull();
		expect(screen.queryByText("Nothing is watching yet")).toBeNull();
	});
});

describe("AlertsPage — first paint from the prefetched cache (B1)", () => {
	it("paints both sections from the cache and issues no read on mount", async () => {
		renderHub((client) => {
			client.setQueryData([["alerts", "settings"], { input: undefined, type: "query" }], SETTINGS);
			for (const list of ["policies", "channels"]) {
				client.setQueryData([["alerts", list], { input: {}, type: "query" }], EMPTY_PAGE);
			}
			client.setQueryData([["alerts", "routing"], { input: undefined, type: "query" }], NO_ROUTING);
			client.setQueryData([["alerts", "ruleStats"], { input: undefined, type: "query" }], []);
			// Open now is an infinite query holding its first page, as the route prefetches it.
			client.setQueryData([["alerts", "open"], { input: { view: "open" }, type: "infinite" }], {
				pages: [NO_OPEN_ALERTS],
				pageParams: [null],
			});
		});
		expect(screen.getByText("Nothing is watching yet")).toBeInTheDocument();
		expect(screen.getByRole("heading", { level: 2, name: "How you get told" })).toBeInTheDocument();
		// Give any mount effect a turn to fire a read.
		await waitFor(() => expect(readPaths()).toEqual([]));
	});
});
