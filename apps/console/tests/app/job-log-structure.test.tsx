// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Log tab's structure (Jobs §3.2): phase sections from the runner's markers, find over the whole
// log through the server, the new-lines pill, wrap and download.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	find: vi.fn(),
	window: vi.fn(),
}));

vi.mock("@/lib/rpc/client", () => ({
	orpc: {
		jobs: {
			logFind: {
				queryOptions: ({ input }: { input: { id: string; text: string } }) => ({
					queryKey: ["logFind", input.id, input.text],
					queryFn: () => h.find(input),
				}),
			},
		},
		runners: { list: { queryOptions: () => ({ queryKey: ["runners"], queryFn: async () => ({ runners: [] }) }) } },
	},
	rpcClient: { jobs: { logWindow: (input: unknown) => h.window(input) } },
}));

import { JobLog, type JobLogProps } from "@/app/(private)/[org]/~/jobs/[id]/job-log";
import type { JobLogEntry } from "@/hooks/use-job-log-stream";

const T = "2026-12-26T13:00:00.000Z";
let nextId = 1;
const row = (log_chunk: string, stream_type = "STDOUT"): JobLogEntry => ({ id: nextId++, log_chunk, stream_type, created_at: T });

/** A deploy log with three phases, the last one failed. */
function deployLog(): JobLogEntry[] {
	nextId = 1;
	return [
		row("▸ Job claimed — preparing workspace…\n"),
		row("::phase prepare 2026-12-26T13:00:00Z\n", "SYSTEM"),
		row("Initializing the backend...\nInitializing provider plugins...\n"),
		row("::phase plan 2026-12-26T13:01:00Z\n", "SYSTEM"),
		row("Plan: 3 to add, 0 to change, 0 to destroy.\n"),
		row("::phase apply 2026-12-26T13:02:00Z\n", "SYSTEM"),
		row("aws_vpc.main: Creating...\nError: creating EC2 Instance: InsufficientInstanceCapacity\n"),
		row("::phase end 2026-12-26T13:04:30Z failed\n", "SYSTEM"),
	];
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderLog(props: Partial<JobLogProps> = {}) {
	return render(
		<JobLog logs={deployLog()} status="FAILED" active={false} createdAt={T} org="acme" jobId="job-1" stream={null} onReconnect={vi.fn()} {...props} />,
		{ wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
	);
}

beforeEach(() => {
	client.clear();
	h.find.mockReset();
	h.window.mockReset();
	window.localStorage.clear();
	Element.prototype.scrollIntoView = vi.fn();
});

describe("phases", () => {
	it("draws a header per phase with its lines and duration; the last is open, earlier ones folded", () => {
		renderLog();
		const headers = screen.getAllByRole("button", { expanded: false }).concat(screen.getAllByRole("button", { expanded: true }));
		expect(headers.map((b) => b.getAttribute("data-phase")).sort()).toEqual(["apply", "plan", "prepare", "start"]);
		const apply = screen.getByRole("button", { name: /Applying/ });
		expect(apply).toHaveAttribute("aria-expanded", "true");
		expect(apply).toHaveTextContent("lines 8–9");
		expect(apply).toHaveTextContent("2m 30s");
		expect(screen.getByRole("button", { name: /Planning/ })).toHaveAttribute("aria-expanded", "false");
		// The marker lines are structure, not text.
		expect(screen.queryByText(/::phase/)).toBeNull();
		expect(screen.getByText("Error: creating EC2 Instance: InsufficientInstanceCapacity")).toBeInTheDocument();
		expect(screen.queryByText("Plan: 3 to add, 0 to change, 0 to destroy.")).toBeNull();
	});

	it("a folded phase opens on click", () => {
		renderLog();
		fireEvent.click(screen.getByRole("button", { name: /Planning/ }));
		expect(screen.getByText("Plan: 3 to add, 0 to change, 0 to destroy.")).toBeInTheDocument();
	});

	it("counts lines, not rows: a row of two lines is two numbered lines", () => {
		renderLog();
		expect(document.querySelector('[data-slot="job-log-strip"]')).toHaveTextContent("10 lines");
		fireEvent.click(screen.getByRole("button", { name: /Preparing/ }));
		expect(document.getElementById("L4")).toHaveTextContent("Initializing provider plugins...");
	});
});

describe("find over the whole log (Jobs S7)", () => {
	it("asks the server, says n of N, and Enter goes to the match, opening its folded phase", async () => {
		h.find.mockResolvedValue({ lines: [6], total: 1 });
		renderLog();
		const input = screen.getByRole("textbox", { name: "Find in the whole log" });
		fireEvent.change(input, { target: { value: "plan:" } });
		await waitFor(() => expect(h.find).toHaveBeenCalledWith({ id: "job-1", text: "plan:" }));
		// The find count, and the folded phase's match count beside its header.
		await screen.findAllByText("1 match");
		fireEvent.keyDown(input, { key: "Enter" });
		expect(screen.getByText("1 of 1")).toBeInTheDocument();
		expect(screen.getByText("Plan: 3 to add, 0 to change, 0 to destroy.")).toBeInTheDocument();
		expect(document.getElementById("L6")).toHaveAttribute("data-match");
	});

	it("a match the stream has not delivered is read from the server as a window", async () => {
		h.find.mockResolvedValue({ lines: [40_000], total: 1 });
		h.window.mockResolvedValue({ first: 39_000, lines: [{ id: 99, ord: 1, text: "far away line", stream_type: "STDOUT", created_at: T }] });
		renderLog();
		const input = screen.getByRole("textbox", { name: "Find in the whole log" });
		fireEvent.change(input, { target: { value: "far" } });
		// The find count, and the folded phase's match count beside its header.
		await screen.findAllByText("1 match");
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" });
		});
		expect(h.window).toHaveBeenCalledWith({ id: "job-1", from: 39_000, limit: 2_000 });
		expect(await screen.findByText("far away line")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Back to the log" }));
		expect(screen.queryByText("far away line")).toBeNull();
	});

	it("Escape clears the search", async () => {
		h.find.mockResolvedValue({ lines: [], total: 0 });
		renderLog();
		const input = screen.getByRole("textbox", { name: "Find in the whole log" });
		fireEvent.change(input, { target: { value: "nothing" } });
		await screen.findByText("No matches");
		fireEvent.keyDown(input, { key: "Escape" });
		expect(input).toHaveValue("");
	});
});

describe("the strip", () => {
	it("downloads the whole log from the download route", () => {
		renderLog();
		expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute("href", "/api/stream/jobs/job-1/download");
	});

	it("wrap is a toggle, kept on this browser", () => {
		renderLog();
		const wrap = screen.getByRole("button", { name: "Wrap" });
		expect(wrap).toHaveAttribute("aria-pressed", "true");
		fireEvent.click(wrap);
		expect(wrap).toHaveAttribute("aria-pressed", "false");
		expect(window.localStorage.getItem("alethia.jobs.log.wrap")).toBe("0");
	});

	it("a live job offers pause, and new lines while paused raise the pill", () => {
		const logs = deployLog().slice(0, 7);
		const view = renderLog({ logs, status: "PROCESSING", active: true, stream: "open" });
		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		view.rerender(
			<JobLog
				logs={[...logs, row("aws_vpc.main: Still creating...\n")]}
				status="PROCESSING"
				active
				createdAt={T}
				org="acme"
				jobId="job-1"
				stream="open"
				onReconnect={vi.fn()}
			/>,
		);
		expect(screen.getByRole("button", { name: "1 new line · Jump to latest" })).toBeInTheDocument();
	});
});
