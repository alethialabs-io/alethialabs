// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Connectors page's four renders (#6124, RUBRIC B3/B4; carried into the 2026-12-26 redesign,
// where the page reads the board AND the connections list): pending is the table-shaped skeleton, a
// refused read is its own state, a failed read is a region error with a retry, and data is the table
// — an error is never an empty table, and pending is never Start here. Also: the page sets no timer
// (the 30 s `router.refresh()` loop is gone; the bus keeps it live).

import { ORPCError, createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import type { AppRouter } from "@/lib/rpc/router";

const board = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
const list = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh }),
	usePathname: () => "/acme/~/connectors",
	useSearchParams: () => new URLSearchParams(""),
}));
vi.mock("@/app/server/actions/connectors", () => ({
	deleteConnectorCredential: vi.fn(),
	saveConnectorCredential: vi.fn(),
}));
vi.mock("@/app/server/actions/identities", () => ({
	deleteProviderToken: vi.fn(),
	disconnectCloudAccount: vi.fn(),
	renameCloudAccount: vi.fn(),
	verifyCloudAccount: vi.fn(),
	connectCloudAccount: vi.fn(),
	startCloudConnect: vi.fn(),
}));
vi.mock("@/lib/auth/client", () => ({ authClient: {} }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn(), captureException: vi.fn() }));
vi.mock("@/lib/query/use-connectors-query", () => ({
	useConnectorsBoard: () => board.state,
	useConnectionsList: () => list.state,
}));
vi.mock("@/app/server/actions/agents/connections", () => ({ disconnectAgent: vi.fn() }));
vi.mock("@/app/server/actions/feedback", () => ({ requestCloud: vi.fn() }));

import { ConnectorsPage } from "@/components/connectors/connectors-page";
import { buildConnectionRows, connectionFacets } from "@/components/connectors/connections";

/** One observability connector from the catalog, with its credential stored. */
const datadog: ConnectorWithConnection = {
	id: "c-datadog",
	slug: "datadog",
	name: "Datadog",
	description: "Datadog.",
	category: "observability",
	auth_method: "api_key",
	organization: "Datadog, Inc.",
	icon_url: "/icons/datadog.png",
	docs_url: null,
	support_url: null,
	privacy_url: null,
	status: "active",
	sort_order: 0,
	created_at: null,
	updated_at: null,
	connected: true,
	connection_details: null,
	group: "observability",
};

/** Datadog's one row. */
const rows = buildConnectionRows({ integrations: [datadog], agents: [], agentAccessEnabled: true });

/** The list's first page, settled on Datadog's row; `over` sets its query state. */
function settledList(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		rows,
		facets: connectionFacets(rows),
		universeEmpty: false,
		query: { isLoading: false, isError: false, data: {}, error: null, refetch: vi.fn(), ...over },
		isPending: false,
		isPlaceholderData: false,
		hasMore: false,
		loadingMore: false,
		loadMoreFailed: false,
		loadMore: vi.fn(),
	};
}

/** Renders the board under a fresh client. */
function renderBoard() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return render(<ConnectorsPage orgSlug="acme" />, { wrapper });
}

/**
 * The error the REAL browser client throws when the read route answers `status` with plain JSON —
 * how the route refuses a request with no session (401) or an actor it will not serve (403), before
 * any procedure runs. Non-defined: it carries only the status.
 */
async function wireError(status: number, error: string): Promise<unknown> {
	const client: RouterClient<AppRouter> = createORPCClient(
		new RPCLink({
			url: "http://console.test/acme/~/rpc",
			method: () => "GET",
			fetch: async () => Response.json({ error }, { status }),
		}),
	);
	return client.connectors.board({}).then(
		() => {
			throw new Error("the read was expected to fail");
		},
		(thrown: unknown) => thrown,
	);
}

/** The board's data with one connector on it. */
const boardData = {
	integrations: [datadog],
	canManage: false,
	platformConfigured: {},
	offeredClouds: [],
};

const settled = { isPending: false, isError: false, isRefetching: false, data: undefined, error: null, refetch: vi.fn() };

beforeEach(() => {
	vi.clearAllMocks();
	list.state = settledList();
});

describe("ConnectorsPage — the four renders of its reads", () => {
	it("pending: the table-shaped skeleton, never the empty state", () => {
		board.state = { ...settled, isPending: true };
		const { container } = renderBoard();
		expect(container.querySelector('[data-skeleton="connectors"]')).not.toBeNull();
		expect(screen.queryByText("Start here")).toBeNull();
	});

	it("failed: a region error with a retry — not an empty table, not a skeleton", () => {
		board.state = { ...settled, isError: true, error: new Error("boom") };
		const { container } = renderBoard();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load connections");
		expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
		expect(screen.queryByText("Start here")).toBeNull();
		expect(container.querySelector('[data-skeleton="connectors"]')).toBeNull();
	});

	it("refused: its own state, distinct from the failure", () => {
		board.state = { ...settled, isError: true, error: new ORPCError("FORBIDDEN", { defined: true }) };
		const { container } = renderBoard();
		expect(screen.getByText("You don't have access to connections")).toBeInTheDocument();
		expect(container.querySelector('[data-state="refused"]')).toHaveAttribute("data-refusal", "forbidden");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it("a failed REFRESH keeps the table and says it may be stale — not blank, not the region error", () => {
		const refetch = vi.fn();
		board.state = {
			...settled,
			isError: true,
			error: new Error("boom"),
			refetch,
			data: boardData,
		};
		renderBoard();
		expect(screen.getAllByText("Datadog").length).toBeGreaterThan(0);
		expect(screen.getByText("Couldn't refresh — showing earlier data")).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load connections")).toBeNull();
		screen.getByRole("button", { name: "Try again" }).click();
		expect(refetch).toHaveBeenCalled();
	});

	it("data: the table, with no timer and no route refresh", () => {
		const setInterval = vi.spyOn(globalThis, "setInterval");
		board.state = {
			...settled,
			data: boardData,
		};
		renderBoard();
		expect(screen.getAllByText("Datadog").length).toBeGreaterThan(0);
		expect(setInterval).not.toHaveBeenCalled();
		expect(refresh).not.toHaveBeenCalled();
		setInterval.mockRestore();
	});
});

describe("ConnectorsPage — the read route's own plain-JSON answers", () => {
	let unauthorized: unknown;
	let forbidden: unknown;
	let internal: unknown;

	beforeAll(async () => {
		unauthorized = await wireError(401, "Unauthorized");
		forbidden = await wireError(403, "Forbidden");
		internal = await wireError(500, "Internal");
	});

	/** Asserts the rest of the refused render: no region error, and no retry. */
	function expectNoRegionErrorOrRetry() {
		expect(screen.queryByText("Couldn't load connections")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	}

	it("a plain 401 (session expired) renders the refused state, not the region error", () => {
		board.state = { ...settled, isError: true, error: unauthorized };
		renderBoard();
		expect(screen.getByText("Your session has ended")).toBeInTheDocument();
		expect(screen.getByText("Sign in again to see connections.")).toBeInTheDocument();
		expectNoRegionErrorOrRetry();
	});

	it("a plain 403 renders the refused state, and does not tell the viewer to sign in", () => {
		board.state = { ...settled, isError: true, error: forbidden };
		renderBoard();
		expect(screen.getByText("You don't have access to connections")).toBeInTheDocument();
		expect(screen.queryByText(/sign in/i)).toBeNull();
		expectNoRegionErrorOrRetry();
	});

	it("a plain 500 is still a region error with a retry", () => {
		board.state = { ...settled, isError: true, error: internal };
		renderBoard();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load connections");
		expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
		expect(screen.queryByText("Your session has ended")).toBeNull();
		expect(screen.queryByText("You don't have access to connections")).toBeNull();
	});

	it("a typed FORBIDDEN is still refused", () => {
		board.state = { ...settled, isError: true, error: new ORPCError("FORBIDDEN", { defined: true }) };
		renderBoard();
		expect(screen.getByText("You don't have access to connections")).toBeInTheDocument();
		expectNoRegionErrorOrRetry();
	});

	it("a REFUSED refresh behind the table keeps the rows and offers no retry that cannot work", () => {
		board.state = { ...settled, isError: true, error: unauthorized, data: boardData };
		renderBoard();
		expect(screen.getAllByText("Datadog").length).toBeGreaterThan(0);
		expect(screen.getByText("Your session has ended — showing earlier data")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it("a refresh refused for the viewer's role says access changed, not that the session ended", () => {
		board.state = { ...settled, isError: true, error: forbidden, data: boardData };
		renderBoard();
		expect(screen.getByText("Your access to connections changed — showing earlier data")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});
});
