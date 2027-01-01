// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The value drill-down, now a small modal (org settings design 2026-12-31, classification Δ1). Locks
// the fetch-error UX (#713): on a failure it must NOT read as "nothing carries this value", which would
// invite deleting a value that may be in use; it says so in problem ink beside a retry. And the rows
// are kinds in words, never the raw enum slug.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ValueDTO } from "@/app/server/actions/classification/dimensions";
import { ValueDrillDialog } from "@/components/classification/value-drill-dialog";

// The breakdown is the `classification.valueBreakdown` GET read since #6129.
const { breakdown } = vi.hoisted(() => ({ breakdown: vi.fn() }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc({ "classification.valueBreakdown": (input) => breakdown(input) }).orpc };
});

/** Renders under a fresh QueryClient (retries off so a mock rejection fails fast). */
function render(ui: ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const VALUE: ValueDTO = {
	id: "v1",
	dimension_id: "d1",
	value: "confidential",
	label: "Confidential",
	color: null,
	enforcement: null,
	position: 0,
	assignmentCount: 3,
};

describe("ValueDrillDialog", () => {
	beforeEach(() => {
		breakdown.mockReset();
	});

	it("is a modal named by the value, with the dimension and the count under it", async () => {
		breakdown.mockResolvedValue([]);
		render(<ValueDrillDialog value={VALUE} dimensionLabel="Data classification" onClose={() => {}} />);
		const dialog = await screen.findByRole("dialog", { name: "Confidential" });
		expect(dialog).toHaveAccessibleDescription("Data classification · 3 resources");
		// The footer's Close, beside the dialog's own corner close.
		expect(within(dialog).getAllByRole("button", { name: "Close" }).length).toBeGreaterThanOrEqual(1);
	});

	it("counts the resources by kind, in words", async () => {
		breakdown.mockResolvedValue([
			{ resource_kind: "project_environment", count: 2 },
			{ resource_kind: "project", count: 1 },
		]);
		render(<ValueDrillDialog value={VALUE} dimensionLabel="Data classification" onClose={() => {}} />);
		const list = await screen.findByRole("list", { name: "Resources carrying Confidential, by kind" });
		const rows = within(list).getAllByRole("listitem");
		expect(rows.map((r) => r.textContent)).toEqual(["Environment2", "Project1"]);
		expect(screen.queryByText("project_environment")).toBeNull();
		expect(breakdown).toHaveBeenCalledWith({ valueId: "v1" });
	});

	it("shows an error and a retry, never 'nothing carries it', when the read fails", async () => {
		breakdown.mockRejectedValue(new Error("boom"));
		render(<ValueDrillDialog value={VALUE} dimensionLabel="Data classification" onClose={() => {}} />);
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load which resources carry this value."));
		expect(screen.queryByText("No resource carries this value.")).toBeNull();
		expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
	});

	it("says so when nothing carries the value", async () => {
		breakdown.mockResolvedValue([]);
		render(<ValueDrillDialog value={{ ...VALUE, assignmentCount: 0 }} dimensionLabel="Data classification" onClose={() => {}} />);
		expect(await screen.findByText("No resource carries this value.")).toBeInTheDocument();
	});

	it("renders nothing while no value is open", () => {
		render(<ValueDrillDialog value={null} dimensionLabel="Data classification" onClose={() => {}} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(breakdown).not.toHaveBeenCalled();
	});
});
