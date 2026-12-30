// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Export window's format step (Evidence beta addition, ruled 2026-12-29): the format comes first —
// the proof bundle, the PDF summary or the CSV of every check — and it is what the action is asked
// for. The bundle's file tree is shown only for the bundle; the ready card says what the chosen file
// is. The read is `evidence.asOf`, faked at the `orpc` seam; the action is a stand-in.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const rpc = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler>, calls: [] as FakeCall[] }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(rpc.handlers, rpc.calls).orpc };
});
const action = vi.hoisted(() => ({ mutate: vi.fn(), data: undefined as unknown }));
vi.mock("@/lib/actions/use-action-mutation", () => ({
	useActionMutation: () => ({ mutate: action.mutate, isPending: false, data: action.data }),
}));
vi.mock("@/app/server/actions/evidence-export", () => ({ prepareEvidenceExportAction: vi.fn() }));

const { ExportDialog } = await import("@/components/evidence/modals/export-dialog");
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";

const ROW: EvidenceListRow = {
	projectId: "p1",
	projectName: "payments",
	projectSlug: "payments",
	environmentId: "00000000-0000-4000-8000-000000000001",
	environmentName: "prod",
	stage: "production",
	provider: "aws",
	region: "eu-west-1",
	verify: null,
	drift: null,
	security: null,
	id: "00000000-0000-4000-8000-000000000001",
	attention: "never",
	states: ["never"],
	exceptions: [],
	sortText: "30 payments / prod",
};

/** Renders the window over ROW, as of 30 Dec 2026, for every production environment. */
function renderDialog() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
	return render(
		<ExportDialog row={ROW} org="acme" scope="prod" asOf="2026-12-30" now={Date.parse("2026-12-30T12:00:00Z")} onScope={vi.fn()} onClose={vi.fn()} />,
		{ wrapper },
	);
}

beforeEach(() => {
	action.mutate.mockReset();
	action.data = undefined;
	rpc.handlers["evidence.asOf"] = () => Promise.resolve({ rows: [] });
});

describe("the Export window's format step", () => {
	it("asks for the format first, with the bundle chosen", async () => {
		renderDialog();
		await act(async () => {});
		const groups = screen.getAllByRole("radiogroup");
		expect(groups[0]).toHaveAccessibleName("Format");
		expect(groups[1]).toHaveAccessibleName("What to include");
		const formats = within(groups[0] as HTMLElement).getAllByRole("radio");
		expect(formats.map((r) => r.textContent)).toEqual([
			expect.stringContaining("Proof bundle (.zip)"),
			expect.stringContaining("PDF summary"),
			expect.stringContaining("CSV of every check"),
		]);
		expect(within(groups[0] as HTMLElement).getByRole("radio", { checked: true })).toHaveTextContent("Proof bundle (.zip)");
		expect(screen.getByText("summary.pdf")).toBeInTheDocument();
		expect(screen.getByText("checks.csv")).toBeInTheDocument();
	});

	it("prepares the format chosen, and shows the bundle's files only for the bundle", async () => {
		renderDialog();
		await act(async () => {});
		fireEvent.click(screen.getByRole("radio", { name: /^PDF summary/ }));
		expect(screen.getByRole("radio", { name: /^PDF summary/ })).toHaveAttribute("aria-checked", "true");
		expect(screen.queryByText("In the bundle")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Prepare export" }));
		expect(action.mutate).toHaveBeenCalledWith(expect.objectContaining({ format: "pdf", scope: "prod" }));
	});

	it("moves the format with the arrow keys, as a radio group does", async () => {
		renderDialog();
		await act(async () => {});
		const bundle = screen.getByRole("radio", { name: /^Proof bundle/ });
		fireEvent.keyDown(bundle, { key: "ArrowUp" });
		expect(screen.getByRole("radio", { name: /^CSV of every check/ })).toHaveAttribute("aria-checked", "true");
	});

	it("says what a ready CSV holds: its rows, size and the day it is as of", async () => {
		action.data = {
			format: "csv",
			token: "1798675200-00000000-0000-4000-8000-000000000002.csv",
			fileName: "alethia-evidence-checks-2026-12-30.csv",
			environments: 3,
			receipts: 0,
			rows: 1284,
			sizeBytes: 98_304,
			asOfDay: "2026-12-30",
			expiresAt: "2026-12-31T12:00:00.000Z",
		};
		renderDialog();
		expect(screen.getByText("Proof ready")).toBeInTheDocument();
		expect(screen.getByText("alethia-evidence-checks-2026-12-30.csv")).toBeInTheDocument();
		expect(screen.getByText(/One row per check: environment, check, result, plan digest, time\./)).toBeInTheDocument();
		expect(screen.getByText(/3 environments · 1,284 rows/)).toBeInTheDocument();
		const download = screen.getByRole("link", { name: "Download" });
		expect(download).toHaveAttribute("href", "/acme/~/evidence/export/1798675200-00000000-0000-4000-8000-000000000002.csv");
		expect(download).toHaveAttribute("download", "alethia-evidence-checks-2026-12-30.csv");
	});
});
