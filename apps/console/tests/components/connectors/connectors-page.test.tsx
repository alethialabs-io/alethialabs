// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Connectors page's settled render (redesign 2026-12-26, direction A "Your connections"):
//
//   · one table of what the organization has connected, under quiet group rows, a cloud account per
//     row — and a healthy row carries NO state text (no "Connected" beside a dot);
//   · a viewer who may not manage connections reads the same table with one line saying so;
//   · a brand-new organization gets Start here, not an empty table; a filter that matched nothing
//     is not that;
//   · an older link's `?type=cloud` reads as the Clouds kind;
//   · a `?connect=` link that cannot open is refused with its reason and removes only its own
//     param; a git link that failed at the provider reopens that provider's connect view saying why;
//   · Settings › Connected agents folded in: `?disconnect=agent:<grant>` confirms and disconnects
//     the grant by its id (the audit fixture `connectors.agent.disconnect` points here).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import type { ConnectedAgent } from "@/lib/agents/grants";

const h = vi.hoisted(() => ({
	board: {} as Record<string, unknown>,
	list: {} as Record<string, unknown>,
	listFilters: [] as unknown[],
	params: "",
	replace: vi.fn(),
	push: vi.fn(),
	agents: [] as unknown[],
	disconnectAgent: vi.fn(),
	toastInfo: vi.fn(),
	toastError: vi.fn(),
	linkSocial: vi.fn(),
	projects: [] as unknown[],
	disconnectCloudAccount: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: h.replace, push: h.push, refresh: vi.fn() }),
	usePathname: () => "/acme/~/connectors",
	useSearchParams: () => new URLSearchParams(h.params),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { info: h.toastInfo, success: vi.fn(), error: h.toastError }),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"workspace.projects": async () => h.projects,
			"agents.connected": async () => ({ connected: h.agents, catalog: [], agentAccessEnabled: true }),
			"classification.canEdit": async () => false,
			"classification.assignments": async () => [],
			"classification.assignmentsForKind": async () => ({}),
			"classification.dimensions": async () => [],
			"deletion.blockers": async () => ({ subjectId: "ci", blockers: [], may: {}, runnerMay: {} }),
		}).orpc,
	};
});
vi.mock("@/app/server/actions/agents/connections", () => ({ disconnectAgent: h.disconnectAgent }));
vi.mock("@/app/server/actions/classification/assignments", () => ({
	assignClassification: vi.fn(),
	unassignClassification: vi.fn(),
}));
vi.mock("@/app/server/actions/connectors", () => ({
	deleteConnectorCredential: vi.fn(),
	saveConnectorCredential: vi.fn(),
}));
vi.mock("@/app/server/actions/feedback", () => ({ requestCloud: vi.fn() }));
vi.mock("@/app/server/actions/identities", () => ({
	deleteProviderToken: vi.fn(),
	disconnectCloudAccount: h.disconnectCloudAccount,
	renameCloudAccount: vi.fn(),
	verifyCloudAccount: vi.fn(),
	connectCloudAccount: vi.fn(),
	startCloudConnect: vi.fn(),
}));
vi.mock("@/lib/auth/client", () => ({ authClient: { linkSocial: h.linkSocial } }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn(), captureException: vi.fn() }));
vi.mock("@/lib/query/use-connectors-query", () => ({
	useConnectorsBoard: () => h.board,
	useConnectionsList: (filter: unknown) => {
		h.listFilters.push(filter);
		return h.list;
	},
}));

import { ConnectorsPage } from "@/components/connectors/connectors-page";
import { buildConnectionRows, connectionFacets, type ConnectionRow } from "@/components/connectors/connections";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";

/** A catalogue row with nothing connected; `over` makes it the connector a test needs. */
function connector(over: Partial<ConnectorWithConnection>): ConnectorWithConnection {
	return {
		id: `c-${over.slug ?? "datadog"}`,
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
		connected: false,
		connection_details: null,
		group: "observability",
		...over,
	};
}

const aws = connector({
	slug: "aws",
	name: "AWS",
	category: "cloud",
	auth_method: "iam_role",
	group: "clouds",
	connected: true,
	accounts: [
		{ identityId: "acc-prod", name: "Prod AWS", label: "123456789012", status: "connected" },
		{ identityId: "acc-stage", name: "Staging AWS", label: "210987654321", status: "failed" },
	],
});

const bitbucket = connector({
	slug: "bitbucket",
	name: "Bitbucket",
	category: "git",
	auth_method: "oauth",
	group: "source",
});

/** A cloud this deployment does not offer, on the board because the org has an account on it. */
const farCloud = connector({
	slug: "farcloud",
	name: "Far Cloud",
	category: "cloud",
	auth_method: "ram_role",
	group: "clouds",
	connected: true,
	accounts: [{ identityId: "far-1", name: "Old Far", status: "connected" }],
});

const claude: ConnectedAgent = {
	grantId: "22222222-2222-4222-8222-222222222222",
	clientId: "https://claude.ai/oauth/claude-code-client-metadata",
	identity: { app: null, name: "Claude Code", icon: null, host: "claude.ai" },
	verified: true,
	scopes: ["read"],
	projectIds: null,
	connectedAt: "2026-12-20T09:00:00.000Z",
};

/** Settles the board and the list's first page. */
function settle({
	integrations,
	rows,
	canManage = true,
	offeredClouds = ["aws"],
	universeEmpty = rows.length === 0,
}: {
	integrations: ConnectorWithConnection[];
	rows: ConnectionRow[];
	canManage?: boolean;
	offeredClouds?: string[];
	universeEmpty?: boolean;
}): void {
	h.board = {
		isPending: false,
		isError: false,
		error: null,
		refetch: vi.fn(),
		data: { integrations, canManage, platformConfigured: { aws: true }, offeredClouds },
	};
	h.list = {
		rows,
		facets: connectionFacets(rows),
		universeEmpty,
		query: { isLoading: false, isError: false, data: {}, error: null, refetch: vi.fn() },
		isPending: false,
		isPlaceholderData: false,
		hasMore: false,
		loadingMore: false,
		loadMoreFailed: false,
		loadMore: vi.fn(),
	};
}

/** The rows the server would answer for these sources. */
function rowsOf(integrations: ConnectorWithConnection[], agents: ConnectedAgent[] = []): ConnectionRow[] {
	return buildConnectionRows({ integrations, agents, agentAccessEnabled: true });
}

/** Renders the page under a fresh client. */
function renderPage() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
	return render(<ConnectorsPage orgSlug="acme" />, { wrapper });
}

beforeEach(() => {
	h.params = "";
	h.agents = [];
	h.listFilters = [];
	h.replace.mockReset();
	h.push.mockReset();
	h.toastInfo.mockReset();
	h.disconnectAgent.mockReset();
	h.toastError.mockReset();
	h.linkSocial.mockReset();
	h.projects = [];
	h.disconnectCloudAccount.mockReset();
});

describe("the table", () => {
	it("lists each cloud account as its own row under a quiet group row", () => {
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();
		const table = screen.getByRole("table");
		expect(within(table).getByRole("rowheader", { name: "Clouds" })).toBeInTheDocument();
		expect(table.querySelectorAll("[data-list-item]")).toHaveLength(2);
		expect(within(table).getByText("Prod AWS")).toBeInTheDocument();
		expect(within(table).getByText("123456789012")).toBeInTheDocument();
	});

	it("says a state only on the row that needs something, and never 'Connected'", () => {
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();
		const healthy = document.querySelector('[data-connection="cloud:acc-prod"]');
		const failed = document.querySelector('[data-connection="cloud:acc-stage"]');
		if (!(healthy instanceof HTMLElement) || !(failed instanceof HTMLElement)) throw new Error("rows missing");
		expect(within(failed).getByText("Verification failed")).toBeInTheDocument();
		expect(within(healthy).queryByText(/verif|connected/i)).toBeNull();
		expect(screen.queryByText(/^Connected$/)).toBeNull();
	});

	it("offers one Add connection action and no view toggle", () => {
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();
		expect(screen.getByRole("button", { name: "Add connection" })).toBeInTheDocument();
		expect(screen.queryByRole("radio", { name: /table|cards/i })).toBeNull();
	});

	it("tells a viewer who may not manage connections that it is read-only for them", () => {
		settle({ integrations: [aws], rows: rowsOf([aws]), canManage: false });
		renderPage();
		const note = screen.getByRole("note");
		expect(note).toHaveTextContent("You can see connections but not add or change them.");
		expect(note).toHaveTextContent(MANAGE_DENIED_REASON);
	});
});

describe("the empty states", () => {
	it("gives a brand-new organization Start here, not an empty table", () => {
		settle({ integrations: [connector({ ...aws, connected: false, accounts: [] })], rows: [] });
		renderPage();
		expect(screen.getByText("Connect your first cloud account")).toBeInTheDocument();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("does not mistake a filter that matched nothing for a new organization", () => {
		h.params = "search=nothing";
		settle({ integrations: [aws], rows: [], universeEmpty: false });
		renderPage();
		expect(screen.queryByText("Connect your first cloud account")).toBeNull();
		expect(screen.queryByRole("table")).toBeNull();
	});
});

describe("links", () => {
	it("reads an older link's ?type=cloud as the Clouds kind", async () => {
		h.params = "type=cloud";
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();
		await waitFor(() => expect(h.listFilters.at(-1)).toEqual({ kind: ["clouds"] }));
	});

	it("opens a cloud's connect steps from a pasted ?connect=aws link (SPEC contract, fidelity CON-17)", async () => {
		h.params = "connect=aws";
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();
		await waitFor(() =>
			expect(h.replace).toHaveBeenCalledWith("/acme/~/connectors?wizard=cloud-connect&step=aws", { scroll: false }),
		);
		expect(h.toastInfo).not.toHaveBeenCalled();
	});

	it("refuses ?connect= for a cloud this deployment does not offer, with its reason", async () => {
		h.params = "connect=farcloud";
		settle({ integrations: [aws, farCloud], rows: rowsOf([aws, farCloud]) });
		renderPage();
		await waitFor(() => expect(h.toastInfo).toHaveBeenCalledWith("Far Cloud is not available for new projects in this release."));
		expect(h.replace).toHaveBeenCalled();
	});

	it("refuses a connector that is not available yet, and one no viewer could find", async () => {
		h.params = "connect=sentry";
		const sentry = connector({ slug: "sentry", name: "Sentry", status: "coming_soon" });
		settle({ integrations: [aws, sentry], rows: rowsOf([aws]) });
		renderPage();
		await waitFor(() => expect(h.toastInfo).toHaveBeenCalledWith("Sentry is not available yet."));
	});

	it("says a link names nothing when its connector is not here, removing only its own param", async () => {
		h.params = "kind=clouds&connect=nope";
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();
		await waitFor(() => expect(h.toastInfo).toHaveBeenCalledWith("This link names a connector that is not available here."));
		expect(h.replace).toHaveBeenCalledWith("/acme/~/connectors?kind=clouds", { scroll: false });
	});

	it("opens nothing for a viewer who may not connect, and says why", async () => {
		h.params = "connect=bitbucket";
		settle({ integrations: [aws, bitbucket], rows: rowsOf([aws]), canManage: false });
		renderPage();
		await waitFor(() => expect(h.toastInfo).toHaveBeenCalledWith(MANAGE_DENIED_REASON));
	});
});

describe("a git link", () => {
	it("starts the link with an errorCallbackURL that returns to this page", async () => {
		h.params = "connect=bitbucket";
		h.linkSocial.mockResolvedValue({ error: null });
		settle({ integrations: [aws, bitbucket], rows: rowsOf([aws]) });
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Continue to Bitbucket" }));
		const page = `${window.location.origin}/acme/~/connectors`;
		await waitFor(() =>
			expect(h.linkSocial).toHaveBeenCalledWith({
				provider: "bitbucket",
				callbackURL: page,
				errorCallbackURL: `${page}?link_error=bitbucket`,
			}),
		);
	});

	it("reopens the provider's connect view saying why the round trip failed, and clears the error", async () => {
		h.params = "kind=source&link_error=bitbucket&error=unable_to_get_user_info&error_description=x";
		settle({ integrations: [aws, bitbucket], rows: rowsOf([aws]) });
		renderPage();
		await waitFor(() =>
			expect(h.replace).toHaveBeenCalledWith("/acme/~/connectors?kind=source&connect=bitbucket", { scroll: false }),
		);
		expect(h.toastError).not.toHaveBeenCalled();
	});

	it("says nothing on an ordinary visit", () => {
		settle({ integrations: [aws, bitbucket], rows: rowsOf([aws]) });
		renderPage();
		expect(h.toastError).not.toHaveBeenCalled();
		expect(h.replace).not.toHaveBeenCalledWith(expect.stringContaining("connect="), expect.anything());
	});
});

describe("agents, folded in from Settings › Connected agents", () => {
	it("lists the viewer's own grant under Agents", () => {
		settle({ integrations: [aws], rows: rowsOf([aws], [claude]) });
		renderPage();
		expect(screen.getByRole("rowheader", { name: /Agents/ })).toBeInTheDocument();
		expect(screen.getByText("Claude Code")).toBeInTheDocument();
	});

	it("confirms ?disconnect=agent:<grant> and disconnects that grant by its id", async () => {
		h.params = `disconnect=agent:${claude.grantId}`;
		h.agents = [claude];
		h.disconnectAgent.mockResolvedValue({ ok: true, data: { grantId: claude.grantId } });
		settle({ integrations: [aws], rows: rowsOf([aws], [claude]) });
		renderPage();
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Disconnect Claude Code?")).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Disconnect app" }));
		await waitFor(() => expect(h.disconnectAgent).toHaveBeenCalledWith({ grantId: claude.grantId }));
	});
});

describe("disconnecting a cloud account (?disconnect=<cloud>:<account>)", () => {
	it("names the projects that use it and stays locked until the account's name is typed", async () => {
		const user = userEvent.setup();
		h.params = "disconnect=aws:acc-prod";
		h.projects = [
			{ id: "p-1", project_name: "shop", cloud_identity_id: "acc-prod" },
			{ id: "p-2", project_name: "billing", cloud_identity_id: "acc-prod" },
			{ id: "p-3", project_name: "elsewhere", cloud_identity_id: "other" },
		];
		h.disconnectCloudAccount.mockResolvedValue({ ok: true, data: { identityId: "acc-prod" } });
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();

		const dialog = await screen.findByRole("alertdialog");
		await waitFor(() => expect(within(dialog).getByText(/2 projects use it/)).toBeInTheDocument());
		expect(within(dialog).getByText(/shop cannot be planned, deployed or destroyed/)).toBeInTheDocument();
		expect(within(dialog).queryByText(/elsewhere/)).toBeNull();

		const confirm = within(dialog).getByRole("button", { name: "Disconnect" });
		expect(confirm).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "Prod AWS");
		expect(confirm).toBeEnabled();
		await user.click(confirm);
		await waitFor(() => expect(h.disconnectCloudAccount).toHaveBeenCalledWith({ identityId: "acc-prod" }));
	});

	it("is a plain confirmation that says no project uses it when none does", async () => {
		h.params = "disconnect=aws:acc-prod";
		h.projects = [{ id: "p-3", project_name: "elsewhere", cloud_identity_id: "other" }];
		settle({ integrations: [aws], rows: rowsOf([aws]) });
		renderPage();

		const dialog = await screen.findByRole("alertdialog");
		await waitFor(() => expect(within(dialog).getByText(/No project uses it\./)).toBeInTheDocument());
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		expect(within(dialog).getByRole("button", { name: "Disconnect" })).toBeEnabled();
	});
});
