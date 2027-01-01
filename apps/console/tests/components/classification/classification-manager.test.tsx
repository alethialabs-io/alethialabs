// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Classification, one block per state of the approved design (org settings 2026-12-31,
// classification Δ1–Δ7), plus the earlier findings it must keep:
//   F-27  a viewer who cannot edit is told who can (Δ5): one notice naming the holders of `org:edit`,
//         no New dimension button, no row menus, the switch's value as text;
//   F-28  the search, the selected dimension and the open drill are URL state, and no count is drawn;
//   F-14  a refused quick-add keeps what was typed, and its refusal sits under the box;
//   F-29  a dimension and a value can be reordered from the keyboard (the menus' Move up / Move down).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	search: "",
	createValue: vi.fn<(input: unknown) => Promise<unknown>>(async () => undefined),
	reorderDimensions: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, data: null })),
	reorderValues: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, data: null })),
	deleteValue: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, data: { deleted: true } })),
	deleteDimension: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, data: { deleted: true } })),
	updateDimension: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ ok: true, data: { id: "env" } })),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/classification/dimensions", () => ({
	createDimension: vi.fn(),
	createDimensionWithValues: vi.fn(),
	updateDimension: (input: unknown) => h.updateDimension(input),
	deleteDimension: (input: unknown) => h.deleteDimension(input),
	reorderDimensions: (input: unknown) => h.reorderDimensions(input),
	createValue: (input: unknown) => h.createValue(input),
	updateValue: vi.fn(),
	deleteValue: (input: unknown) => h.deleteValue(input),
	reorderValues: (input: unknown) => h.reorderValues(input),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/classification",
	useSearchParams: () => new URLSearchParams(h.search),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ClassificationManager } from "@/components/classification/classification-manager";

/** A value with `count` resources carrying it. */
function value(dim: string, slug: string, count = 0, enforcement: unknown = null) {
	return {
		id: `${dim}-${slug}`,
		dimension_id: dim,
		value: slug,
		label: slug[0]?.toUpperCase() + slug.slice(1),
		color: null,
		enforcement,
		position: 0,
		assignmentCount: count,
	};
}

/** A dimension holding `values`. */
function dimension(id: string, label: string, values: ReturnType<typeof value>[] = [], extra: Record<string, unknown> = {}) {
	return {
		id,
		key: id,
		label,
		description: null,
		multi: false,
		position: 0,
		appliesTo: [],
		resourceCount: values.reduce((n, v) => n + v.assignmentCount, 0),
		values,
		...extra,
	};
}

/** The fixture of the design: Data classification (single) and Cost center (several). */
function acme() {
	return [
		dimension(
			"data_classification",
			"Data classification",
			[
				value("data_classification", "public", 0),
				value("data_classification", "internal", 3),
				value("data_classification", "confidential", 3),
				value("data_classification", "restricted", 1, { require_approval: true, require_verify_pass: false, min_approvals: 1 }),
			],
			{ resourceCount: 7, description: "Sensitivity tier for the data a resource stores or processes." },
		),
		dimension("cost_center", "Cost center", [value("cost_center", "payments", 3), value("cost_center", "platform", 2)], {
			multi: true,
			resourceCount: 5,
		}),
	];
}

/** One keyset page of the rail holding `rows`: what `classification.dimensionsPage` answers. */
function page(rows: unknown[], universeEmpty = rows.length === 0) {
	return { rows, nextCursor: null, facets: null, universeEmpty };
}

/** Renders the manager over a fresh client. */
function renderManager(ui: ReactElement = <ClassificationManager />) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** The detail pane of the dimension whose heading is `label`. */
async function pane(label: string): Promise<HTMLElement> {
	const heading = await screen.findByRole("heading", { name: label });
	const el = heading.closest<HTMLElement>(".rounded-lg");
	if (!(el instanceof HTMLElement)) throw new Error("the detail pane did not render");
	return el;
}

beforeEach(() => {
	vi.clearAllMocks();
	h.calls.length = 0;
	h.search = "";
	h.handlers["classification.dimensionsPage"] = async () => page([]);
	h.handlers["classification.canEdit"] = async () => true;
	h.handlers["classification.editors"] = async () => null;
	h.handlers["classification.dimensionBreakdown"] = async () => [
		{ resource_kind: "project_environment", count: 4 },
		{ resource_kind: "project", count: 3 },
	];
	h.handlers["classification.valueBreakdown"] = async () => [{ resource_kind: "project_environment", count: 1 }];
});

describe("Proposed: two dimensions (Δ2, Δ3, Δ6, Δ7)", () => {
	beforeEach(() => {
		h.handlers["classification.dimensionsPage"] = async () => page(acme());
	});

	it("the rail reads each figure in one unit, with no single/multi mark and no list count", async () => {
		renderManager();
		// The rail row is named by its label, key and counts; the header's "More for …" menu shares the label.
		const row = await screen.findByRole("button", { name: /^Data classification/ });
		expect(row).toHaveTextContent("4 values");
		expect(row).toHaveTextContent("7 resources");
		expect(row).not.toHaveTextContent(/tagged|single|multi/i);
		expect(screen.queryByText("Dimensions")).toBeNull();
	});

	it("each value shows its count, or Not used, with no usage bar", async () => {
		renderManager();
		const detail = await pane("Data classification");
		expect(within(detail).getByText("Not used")).toBeInTheDocument();
		expect(within(detail).getAllByRole("button", { name: /3 resources carry it/ })).toHaveLength(2);
		expect(within(detail).getByRole("button", { name: /Restricted: 1 resource carries it/ })).toHaveTextContent("1 resource");
		// No usage bar: nothing in a value row is drawn to a width.
		for (const row of within(detail).getAllByRole("listitem")) expect(row.querySelector("[style*='width']")).toBeNull();
	});

	it("names the switch row after the setting, with one sentence for its current value", async () => {
		renderManager();
		const detail = await pane("Data classification");
		const sw = within(detail).getByRole("switch", { name: "Several values per resource" });
		expect(sw).not.toBeChecked();
		expect(sw).toHaveAccessibleDescription("A resource holds one value; assigning another replaces it.");
		expect(within(detail).queryByText("One value per resource")).toBeNull();
	});

	it("says where the dimension is used in one sentence, from the per-kind read", async () => {
		renderManager();
		const detail = await pane("Data classification");
		expect(await within(detail).findByText("7 resources: 4 environments, 3 projects")).toBeInTheDocument();
		expect(within(detail).getByText("In use")).toBeInTheDocument();
	});

	it("has a labelled guide link and an Edit button, not icon-only buttons", async () => {
		renderManager();
		const guide = await screen.findByRole("link", { name: "Read the guide" });
		expect(guide).toHaveAttribute("href", "/docs/guides/classification");
		const detail = await pane("Data classification");
		expect(within(detail).getByRole("button", { name: "Edit" })).toBeInTheDocument();
		expect(within(detail).queryByRole("button", { name: "Edit dimension" })).toBeNull();
		expect(within(detail).queryByText(/drag or use the arrows/)).toBeNull();
	});

	it("a value's menu offers Edit, Move and Delete; the first value has no Move up", async () => {
		const user = userEvent.setup();
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "Actions for Public" }));
		expect(await screen.findByRole("menuitem", { name: "Edit value" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull();
		expect(screen.getByRole("menuitem", { name: "Delete value…" })).toBeInTheDocument();
		await user.click(screen.getByRole("menuitem", { name: "Move down" }));
		await waitFor(() =>
			expect(h.reorderValues).toHaveBeenCalledWith({
				ids: ["data_classification-internal", "data_classification-public", "data_classification-confidential", "data_classification-restricted"],
			}),
		);
	});

	it("the header's menu moves the dimension down the rail, and the first one cannot move up", async () => {
		const user = userEvent.setup();
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "More for Data classification" }));
		expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull();
		await user.click(await screen.findByRole("menuitem", { name: "Move down" }));
		await waitFor(() => expect(h.reorderDimensions).toHaveBeenCalledWith({ ids: ["cost_center", "data_classification"] }));
	});

	it("the count opens the value's usage: it writes ?value= into the address in place", async () => {
		const user = userEvent.setup();
		const replace = vi.spyOn(window.history, "replaceState");
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: /Restricted: 1 resource carries it/ }));
		const href = String(replace.mock.calls.at(-1)?.[2] ?? "");
		expect(href).toContain("value=data_classification-restricted");
		replace.mockRestore();
	});

	it("the usage modal counts the value's resources by kind, in words", async () => {
		h.search = "selected=data_classification&value=data_classification-restricted";
		renderManager();
		const dialog = await screen.findByRole("dialog", { name: "Restricted" });
		expect(within(dialog).getByText("Data classification · 1 resource")).toBeInTheDocument();
		expect(await within(dialog).findByText("Environment")).toBeInTheDocument();
		expect(within(dialog).queryByText("project_environment")).toBeNull();
	});
});

describe("deleting (Δ4)", () => {
	beforeEach(() => {
		h.handlers["classification.dimensionsPage"] = async () => page(acme());
	});

	it("a value's delete names how many resources lose it, and the gate it forced, with the destructive button", async () => {
		const user = userEvent.setup();
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "Actions for Restricted" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete value…" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete “Restricted”?" });
		await waitFor(() =>
			expect(dialog).toHaveTextContent(
				"This removes the value and clears it from the 1 resource that carries it. Promotions into an environment classified Restricted stop requiring manual approval because of it. This can't be undone.",
			),
		);
		const confirm = within(dialog).getByRole("button", { name: "Delete value" });
		expect(confirm).toHaveAttribute("data-variant", "destructive");
		await waitFor(() => expect(confirm).toBeEnabled());
		await user.click(confirm);
		await waitFor(() => expect(h.deleteValue).toHaveBeenCalledWith({ id: "data_classification-restricted" }));
	});

	it("an unused value says nothing carries it, and asks no breakdown", async () => {
		const user = userEvent.setup();
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "Actions for Public" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete value…" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete “Public”?" });
		expect(dialog).toHaveTextContent("This removes the value. No resource carries it. This can't be undone.");
		expect(h.calls.filter((c) => c.path === "classification.valueBreakdown")).toHaveLength(0);
	});

	it("a gate is not mentioned when no environment carries the enforcing value", async () => {
		const user = userEvent.setup();
		h.handlers["classification.valueBreakdown"] = async () => [{ resource_kind: "project", count: 1 }];
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "Actions for Restricted" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete value…" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete “Restricted”?" });
		await waitFor(() => expect(within(dialog).getByRole("button", { name: "Delete value" })).toBeEnabled());
		expect(dialog).not.toHaveTextContent(/Promotions/);
	});

	it("a dimension's delete counts its values and the resources that lose it", async () => {
		const user = userEvent.setup();
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "More for Data classification" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete dimension…" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete “Data classification”?" });
		await waitFor(() =>
			expect(dialog).toHaveTextContent(
				"This removes the dimension and its 4 values, and clears it from the 7 resources that carry it. Promotions into an environment classified Restricted stop requiring manual approval because of it. This can't be undone.",
			),
		);
		expect(within(dialog).getByRole("button", { name: "Delete dimension" })).toHaveAttribute("data-variant", "destructive");
	});

	it("a refused delete stays open with the refusal inside the dialog", async () => {
		const user = userEvent.setup();
		h.deleteValue.mockResolvedValueOnce({ ok: false, error: { kind: "forbidden", message: "Your role can't change the classification." } });
		renderManager();
		const detail = await pane("Data classification");
		await user.click(within(detail).getByRole("button", { name: "Actions for Public" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete value…" }));
		const dialog = await screen.findByRole("alertdialog", { name: "Delete “Public”?" });
		await user.click(within(dialog).getByRole("button", { name: "Delete value" }));
		expect(await within(dialog).findByText("Your role can't change the classification.")).toBeInTheDocument();
	});
});

describe("read-only (Δ5, F-27)", () => {
	beforeEach(() => {
		h.handlers["classification.canEdit"] = async () => false;
		h.handlers["classification.editors"] = async () => ({ names: ["Dana Okoye", "Rafael Costa"], more: 0 });
		h.handlers["classification.dimensionsPage"] = async () => page(acme());
	});

	it("one notice names who can change it; no create button, no menus, no switch", async () => {
		renderManager();
		expect(
			await screen.findByText(/Dana Okoye and Rafael Costa can change it\./),
		).toBeInTheDocument();
		expect(screen.getByText("You can see the classification but not change it.")).toBeInTheDocument();
		const detail = await pane("Data classification");
		expect(screen.queryByRole("button", { name: /New dimension/ })).toBeNull();
		expect(within(detail).queryByRole("button", { name: /Actions for/ })).toBeNull();
		expect(within(detail).queryByRole("button", { name: /More for/ })).toBeNull();
		expect(within(detail).queryByRole("switch")).toBeNull();
		expect(within(detail).getByText("Off")).toBeInTheDocument();
		expect(within(detail).queryByRole("textbox", { name: "New value label" })).toBeNull();
	});

	it("without member names, says what is missing instead", async () => {
		h.handlers["classification.editors"] = async () => ({ names: [], more: 2 });
		renderManager();
		expect(
			await screen.findByText(/Changing it needs edit access to this organization, which your role doesn't include\./),
		).toBeInTheDocument();
	});

	it("the blank slate offers no templates", async () => {
		h.handlers["classification.dimensionsPage"] = async () => page([]);
		renderManager();
		expect(await screen.findByText("No classification yet")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Use the .* template/ })).toBeNull();
	});
});

describe("an editor's blank slate (unchanged)", () => {
	it("invites starting from a template, with the create button live", async () => {
		renderManager();
		expect(await screen.findByText("Start your taxonomy")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Use the Environment template" })).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("button", { name: /New dimension/ })).toBeEnabled());
		expect(screen.getByText("Infrastructure · R&D · Growth · Unallocated")).toBeInTheDocument();
		expect(screen.queryByText("multi")).toBeNull();
	});

	it("a template opens the 680 editor modal filled in", async () => {
		const user = userEvent.setup();
		renderManager();
		await user.click(await screen.findByRole("button", { name: "Use the Data classification template" }));
		const dialog = await screen.findByRole("dialog", { name: "New dimension" });
		expect(within(dialog).getByLabelText("Label")).toHaveValue("Data classification");
		expect(within(dialog).getByText("Restricted")).toBeInTheDocument();
	});
});

describe("the load error (unchanged)", () => {
	it("is a region error with Try again, not the blank slate", async () => {
		h.handlers["classification.dimensionsPage"] = async () => {
			throw new Error("boom");
		};
		renderManager();
		// The rail's read retries once (`retryUnlessRefused`) before it reports the failure.
		expect(await screen.findByText("Couldn't load the classification taxonomy", undefined, { timeout: 4000 })).toBeInTheDocument();
		expect(screen.queryByText("Start your taxonomy")).toBeNull();
	}, 10_000);
});

describe("URL state (F-28)", () => {
	it("a link's ?search= is in the box and asked for at once", async () => {
		h.search = "search=env";
		h.handlers["classification.dimensionsPage"] = async () => page([dimension("env", "Environment")]);
		renderManager();
		expect(screen.getByRole("textbox", { name: "Search dimensions & values" })).toHaveValue("env");
		await screen.findByRole("heading", { name: "Environment" });
		const reads = h.calls.filter((c) => c.path === "classification.dimensionsPage").map((c) => c.input);
		expect(reads.map((r) => JSON.parse(JSON.stringify(r)))).toContainEqual({ search: "env" });
		expect(reads.length).toBeLessThanOrEqual(2);
	});

	it("a link's ?selected= opens that dimension", async () => {
		h.search = "selected=team";
		h.handlers["classification.dimensionsPage"] = async () => page([dimension("env", "Environment"), dimension("team", "Team")]);
		renderManager();
		expect(await screen.findByRole("heading", { name: "Team" })).toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "Environment" })).toBeNull();
	});

	it("a link's ?value= opens that value's usage modal inside the selected dimension", async () => {
		h.search = "selected=team&value=team-core";
		h.handlers["classification.dimensionsPage"] = async () =>
			page([dimension("env", "Environment", [value("env", "dev")]), dimension("team", "Team", [value("team", "core")])]);
		renderManager();
		expect(await screen.findByRole("dialog", { name: "Core" })).toBeInTheDocument();
	});

	it("a ?value= that is not in the selected dimension opens nothing", async () => {
		h.search = "selected=env&value=team-core";
		h.handlers["classification.dimensionsPage"] = async () =>
			page([dimension("env", "Environment", [value("env", "dev")]), dimension("team", "Team", [value("team", "core")])]);
		renderManager();
		await screen.findByRole("heading", { name: "Environment" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("a search that matches nothing in a taxonomy that exists is the filtered empty, with a way back", async () => {
		h.search = "search=gdpr";
		h.handlers["classification.dimensionsPage"] = async () => page([], false);
		renderManager();
		expect(await screen.findByText("No dimensions or values match “gdpr”.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Clear filters" })).toBeInTheDocument();
		expect(screen.queryByText("Start your taxonomy")).toBeNull();
	});
});

describe("quick-add (F-14)", () => {
	it("a refused add keeps what was typed and says why under the box; a successful one clears it", async () => {
		const user = userEvent.setup();
		h.handlers["classification.dimensionsPage"] = async () => page([dimension("env", "Environment", [value("env", "dev")])]);
		h.createValue.mockResolvedValueOnce({ ok: false, error: { kind: "conflict", message: "That value already exists." } });
		renderManager();
		const detail = await pane("Environment");
		const box = within(detail).getByRole("textbox", { name: "New value label" });

		await user.type(box, "Dev{Enter}");
		await waitFor(() => expect(h.createValue).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(box).toBeEnabled());
		expect(box).toHaveValue("Dev");
		expect(within(detail).getByRole("alert")).toHaveTextContent("That value already exists.");

		h.createValue.mockResolvedValueOnce({ ok: true, data: null });
		await user.clear(box);
		await user.type(box, "Prod{Enter}");
		await waitFor(() => expect(box).toHaveValue(""));
	});
});
