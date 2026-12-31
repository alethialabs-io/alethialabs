// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › Service tokens (AGT-L2-U3; org settings design 2026-12-31): the list's distinct answers —
// loading, failed, refused, empty org, no match, populated — none standing in for another; no count
// anywhere; the page's one-line description; the prefix under the name and the expiry on every row;
// Edit and Revoke in the row's menu; the filters as the read's normalized key; and Revoke behind a
// confirmation. The list is mocked at its seam
// (`useKeysetList`) so each state is set directly; the hook's paging is its own test.

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answered, CI_DEPLOY, keysetList, OLD_JENKINS } from "./token-test-kit";

const page = vi.hoisted((): { current: unknown; input: unknown } => ({ current: undefined, input: undefined }));
const actions = vi.hoisted(() => ({
	createConsoleServiceToken: vi.fn(),
	updateServiceTokenAutoApprove: vi.fn(),
	revokeConsoleServiceToken: vi.fn(),
}));

vi.mock("@/lib/query/use-keyset-list", () => ({
	useKeysetList: (_procedure: unknown, input: unknown) => {
		page.input = input;
		return page.current;
	},
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/acme/~/settings/tokens",
	useSearchParams: () => new URLSearchParams(),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/app/server/actions/agents/service-tokens", () => actions);
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	const kit = await import("./token-test-kit");
	return { orpc: fakeOrpc({ "agents.tokenEnvironments": async () => kit.ENVIRONMENTS }).orpc };
});

import { ServiceTokensPage } from "@/components/settings/tokens/service-tokens-page";
import { TokensNoAccess } from "@/components/settings/tokens/tokens-no-access";
import { DEFAULT_SERVICE_TOKEN_FILTERS } from "@/components/settings/tokens/tokens-filters";
import { useServiceTokenFilters } from "@/lib/stores/use-service-token-filters";

/** The page inside a query client, as the route mounts it. */
function renderPage(canManageAgents = true) {
	return render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<ServiceTokensPage canManageAgents={canManageAgents} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	page.current = keysetList({ isPending: true }, { isLoading: true });
	useServiceTokenFilters.setState({ filters: DEFAULT_SERVICE_TOKEN_FILTERS });
});

describe("the service tokens list's answers", () => {
	it("loading: busy, with neither the empty state nor an error", () => {
		const { container } = renderPage();
		expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
		expect(screen.queryByText("No service tokens")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText("No results.")).toBeNull();
	});

	it("error: a failed first page is a region error with a retry, never an empty org", async () => {
		page.current = keysetList({}, { isError: true, error: new Error("network") });
		renderPage();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load service tokens");
		await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
		const list = page.current as { query: { refetch: ReturnType<typeof vi.fn> } };
		expect(list.query.refetch).toHaveBeenCalledOnce();
		expect(screen.queryByText("No service tokens")).toBeNull();
	});

	it("denied: a refusal while live renders the no-access state, naming the permission", () => {
		page.current = keysetList({}, { isError: true, error: new ORPCError("FORBIDDEN", { defined: true }) });
		renderPage();
		expect(screen.getByText("Service tokens are managed by owners and admins")).toBeInTheDocument();
		expect(screen.getByText(/needs the Manage tokens permission/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Create token" })).toBeNull();
		// A refusal while live has no names to give, and does not send the viewer to find a third role.
		expect(screen.queryByText(/Ask someone/)).toBeNull();
		expect(screen.queryByText(/Each acts in this organization/)).toBeNull();
	});

	it("empty: an org with no token gets the first-run state with Create token, and no filter bar", () => {
		page.current = answered([]);
		renderPage();
		expect(screen.getByText("No service tokens")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "How a service token is used" })).toHaveAttribute("href", "/docs/reference/cli/authentication");
		expect(screen.getByRole("button", { name: "Create token" })).toBeInTheDocument();
		expect(screen.queryByRole("searchbox")).toBeNull();
		// The page's description stands above the empty state too.
		expect(screen.getByText(/Each acts in this organization as the person who created it\./)).toBeInTheDocument();
	});

	it("no match: filters that exclude every token offer Clear filters, which resets them", async () => {
		useServiceTokenFilters.setState({ filters: { search: "", status: ["expired"] } });
		page.current = answered([], { universeEmpty: false });
		renderPage();
		expect(screen.getByText("No tokens match these filters.")).toBeInTheDocument();
		await userEvent.setup().click(screen.getByRole("button", { name: "Clear filters" }));
		expect(useServiceTokenFilters.getState().filters).toEqual(DEFAULT_SERVICE_TOKEN_FILTERS);
	});

	it("a token on several projects reads as one line, the first name and +N, with the whole list on focus", () => {
		page.current = answered([
			{
				...CI_DEPLOY,
				projects: [
					{ id: "aaaaaaaa-0000-4000-8000-0000000000a2", name: "web" },
					{ id: "aaaaaaaa-0000-4000-8000-0000000000a3", name: "payments-api" },
					{ id: "aaaaaaaa-0000-4000-8000-0000000000a4", name: "data-platform" },
				],
			},
		]);
		renderPage();
		const row = within(screen.getByRole("table")).getByText("ci-deploy").closest("tr");
		if (!row) throw new Error("ci-deploy row missing");
		expect(row).toHaveTextContent("web+2");
		expect(row).not.toHaveTextContent("payments-api");
		// The "+2" is a tab stop named by the full list, so the keyboard is not shown less than the mouse.
		const more = within(row).getByLabelText("web, payments-api, data-platform");
		expect(more).toHaveAttribute("tabindex", "0");
	});

	it("populated: each token's fields, its status with an explicit tier, and no count", () => {
		page.current = answered([CI_DEPLOY, OLD_JENKINS]);
		const { container } = renderPage();
		const table = screen.getByRole("table");
		const ci = within(table).getByText("ci-deploy").closest("tr");
		expect(ci).not.toBeNull();
		if (!ci) return;
		// The prefix sits under the name, in the same cell; there is no Token column of its own.
		expect(within(ci).getByText("ci-deploy").parentElement).toHaveTextContent("alethia_sat_3f9aK2xQ…");
		expect(within(table).queryByRole("columnheader", { name: "Name" })).toBeNull();
		expect(within(table).getByRole("columnheader", { name: "Token" })).toBeInTheDocument();
		expect(within(table).getByRole("columnheader", { name: "Without approval" })).toBeInTheDocument();
		expect(within(table).getByRole("columnheader", { name: "Expires" })).toBeInTheDocument();
		expect(ci).toHaveTextContent("Read, Plan, Deploy");
		expect(ci).toHaveTextContent("web / staging");
		expect(ci).toHaveTextContent("Never");
		expect(ci).toHaveTextContent("Active");
		const old = within(table).getByText("old-jenkins").closest("tr");
		if (!old) throw new Error("old-jenkins row missing");
		expect(old).toHaveTextContent("All projects");
		expect(old).toHaveTextContent("None");
		expect(old).toHaveTextContent("Revoked");
		// Only an active token has a menu; Edit and Revoke are not loose buttons on the row.
		expect(within(ci).getByRole("button", { name: "Actions for ci-deploy" })).toBeInTheDocument();
		expect(within(ci).queryByRole("button", { name: /^(Edit|Revoke)/ })).toBeNull();
		expect(within(old).queryByRole("button")).toBeNull();
		// The page says, once, whose authority a token carries.
		expect(screen.getByText("Tokens for CI pipelines and agents. Each acts in this organization as the person who created it.")).toBeInTheDocument();
		// The phone's stacked list carries the same tokens.
		expect(screen.getByRole("list", { name: "Service tokens" })).toHaveTextContent("ci-deploy");
		// No count pill, no "N of M", no "Showing …".
		expect(container.querySelector('[data-slot="count-pill"]')).toBeNull();
		expect(container.textContent).not.toMatch(/\bof \d|Showing \d|\d+ tokens?\b/);
	});

	it("each row says when it expires: the date, in the interface's format, or Never", () => {
		const expiring = { ...CI_DEPLOY, id: "cccccccc-0000-4000-8000-0000000000c9", name: "data-nightly", expiresAt: "2027-03-28T09:00:00.000Z" };
		page.current = answered([expiring, CI_DEPLOY]);
		renderPage();
		const table = screen.getByRole("table");
		const row = within(table).getByText("data-nightly").closest("tr");
		if (!row) throw new Error("data-nightly row missing");
		expect(row).toHaveTextContent("28 Mar 2027");
		expect(screen.getByRole("list", { name: "Service tokens" })).toHaveTextContent("Expires: 28 Mar 2027");
		expect(screen.getByRole("list", { name: "Service tokens" })).toHaveTextContent("Expires: Never");
	});

	it("Edit opens from the row's menu as a modal dialog, never a side sheet", async () => {
		page.current = answered([CI_DEPLOY]);
		renderPage();
		const user = userEvent.setup();
		await user.click(within(screen.getByRole("table")).getByRole("button", { name: "Actions for ci-deploy" }));
		await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
		const dialog = await screen.findByRole("dialog", { name: "Edit ci-deploy" });
		expect(dialog).toHaveAttribute("data-framed");
		expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
	});

	it("dims the previous rows while a new filter's first page loads", () => {
		page.current = answered([CI_DEPLOY], { isPlaceholderData: true });
		const { container } = renderPage();
		expect(container.querySelector(".opacity-60")).not.toBeNull();
		expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
	});
});

describe("a viewer without Manage tokens (the route's first paint)", () => {
	it("is told who manages tokens, which permission it is, and who holds it by name", () => {
		render(<TokensNoAccess holders={{ names: ["Dana Okoye", "Rafael Costa"], more: 0 }} />);
		expect(screen.getByRole("heading", { name: "Service tokens are managed by owners and admins" })).toBeInTheDocument();
		expect(
			screen.getByText("Seeing and creating them needs the Manage tokens permission. Dana Okoye and Rafael Costa have it."),
		).toBeInTheDocument();
	});

	it("one holder reads in the singular; more than three are counted", () => {
		const { rerender } = render(<TokensNoAccess holders={{ names: ["Dana Okoye"], more: 0 }} />);
		expect(screen.getByText(/Dana Okoye has it\.$/)).toBeInTheDocument();
		rerender(<TokensNoAccess holders={{ names: ["Ana", "Ben", "Cleo"], more: 1 }} />);
		expect(screen.getByText(/Ana, Ben, Cleo and 1 other have it\.$/)).toBeInTheDocument();
	});

	it("with no names it may show (the viewer may not see members), it names the permission alone", () => {
		render(<TokensNoAccess holders={{ names: [], more: 2 }} />);
		expect(screen.getByText("Seeing and creating them needs the Manage tokens permission.")).toBeInTheDocument();
	});
});

describe("the list's filters", () => {
	it("hands the read the normalized query: statuses sorted, empties dropped", () => {
		page.current = answered([CI_DEPLOY]);
		renderPage();
		expect(page.input).toEqual({});
		act(() => useServiceTokenFilters.getState().set("status", ["revoked", "active"]));
		expect(page.input).toEqual({ status: ["active", "revoked"] });
	});

	it("labels the Status facet in words, with the facet's own counts", async () => {
		page.current = answered([CI_DEPLOY]);
		renderPage();
		await userEvent.setup().click(screen.getByRole("button", { name: /Status/ }));
		// "Expired" appears nowhere else on the page: no listed token is expired.
		expect(await screen.findByText("Expired")).toBeInTheDocument();
		expect(screen.queryByText("expired")).toBeNull();
	});
});

describe("revoking a token", () => {
	it("asks first, then revokes exactly that token", async () => {
		actions.revokeConsoleServiceToken.mockResolvedValue({ ok: true, data: { tokenId: CI_DEPLOY.id } });
		page.current = answered([CI_DEPLOY]);
		renderPage();
		const user = userEvent.setup();
		await user.click(within(screen.getByRole("table")).getByRole("button", { name: "Actions for ci-deploy" }));
		await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("Revoke ci-deploy?");
		expect(dialog).toHaveTextContent("Anything using ci-deploy stops working at once.");
		expect(actions.revokeConsoleServiceToken).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Revoke token" }));
		await waitFor(() => expect(actions.revokeConsoleServiceToken).toHaveBeenCalledWith({ tokenId: CI_DEPLOY.id }));
	});
});

// #7713: the release gate's audit could not click a row's Revoke at 1280px — Playwright reported the
// app shell's page-content wrapper intercepting the click. Nothing covered the row: the table's
// wrapper clips its x-axis by default (`@repo/ui/table`), eight unwrapped columns ran past the frame,
// and the last column — then Edit and Revoke, now the row's menu — was cut off while still reading as visible and enabled, so
// the click landed on the wrapper's padding behind it. jsdom has no layout, so this cannot measure
// the overflow; it pins the two structural answers that make the column reachable at any width, and
// rules out the other candidate (a closed sheet or dialog leaving a layer mounted). The geometry is
// measured by the audit legs (`destructive.spec.ts`, `inert.spec.ts`).
describe("the row actions stay reachable (#7713)", () => {
	it("a table wider than its frame scrolls to the actions column instead of clipping it", () => {
		page.current = answered([CI_DEPLOY]);
		renderPage();
		const table = screen.getByRole("table");
		expect(table.closest('[data-slot="table-container"]')).toHaveAttribute("data-scroll", "true");
		// The actions are the row's LAST cell — the one an overflow cuts off first.
		const row = within(table).getByText("ci-deploy").closest("tr");
		if (!row) throw new Error("ci-deploy row missing");
		const cells = within(row).getAllByRole("cell");
		const last = cells[cells.length - 1];
		if (!last) throw new Error("ci-deploy row has no cells");
		expect(within(last).getByRole("button", { name: "Actions for ci-deploy" })).toBeInTheDocument();
	});

	it("every cell is one line: the table scrolls sideways rather than wrapping a name or a list word by word", () => {
		page.current = answered([CI_DEPLOY]);
		renderPage();
		const table = screen.getByRole("table");
		expect(within(table).getByText("Read, Plan, Deploy")).toHaveClass("whitespace-nowrap");
		expect(within(table).getByText("ci-deploy")).toHaveClass("truncate");
		// The whole stored prefix, never cut by an ellipsis: its 8 random characters tell two tokens apart.
		expect(within(table).getByText("alethia_sat_3f9aK2xQ…")).toHaveClass("whitespace-nowrap");
		// An environment may break only after its slash, never inside a name.
		const env = within(table).getByText("web /");
		expect(env).toHaveClass("whitespace-nowrap");
		expect(env.nextElementSibling).toHaveTextContent("staging");
		expect(env.nextElementSibling).toHaveClass("whitespace-nowrap");
	});

	it("with every sheet and dialog closed, no overlay is mounted over the page, and Revoke opens its confirmation", async () => {
		page.current = answered([CI_DEPLOY]);
		renderPage();
		expect(document.querySelector('[data-slot$="overlay"], [role="dialog"], [role="alertdialog"]')).toBeNull();
		// user-event (by default) refuses a click on an element with `pointer-events: none` in its ancestry.
		const user = userEvent.setup();
		await user.click(within(screen.getByRole("table")).getByRole("button", { name: "Actions for ci-deploy" }));
		await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));
		expect(await screen.findByRole("alertdialog")).toHaveTextContent("Revoke ci-deploy?");
	});
});
