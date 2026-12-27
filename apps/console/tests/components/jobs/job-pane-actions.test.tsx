// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job pane's actions (Deploy a successful PLAN, Re-plan a failed one) through the mutation
// contract (#6121, ADR 0005 D4): each is a `defineAction` returning `ActionResult`, driven by `useActionMutation`.
//
// #5445 still holds: a refusal reaches the toast as the server's own sentence (a `"use server"`
// throw used to become a digest in production), the page stays put, and the action can be pressed
// again. What #6121 adds: the button is disabled while its action is in flight (the double-submit
// guard), Apply sends only the plan job — the server reads the project and environment from it —
// and a settled action invalidates the jobs reads. What the pane adds: a queued job is handed to the
// workspace to select (`onQueued`), instead of the page navigating itself.

import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const applyPlan = vi.fn();
const rerunJob = vi.fn();
const push = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();

vi.mock("@/app/server/actions/jobs", () => ({
	applyPlan: (...a: unknown[]) => applyPlan(...a),
	cancelJob: vi.fn(),
	rerunJob: (...a: unknown[]) => rerunJob(...a),
}));
vi.mock("@/app/server/actions/canvas-writes", () => ({ planEnvironmentAction: vi.fn() }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme", id: JOB_ID }),
	usePathname: () => "/acme/~/jobs",
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ push, refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({
	toast: { error: (...a: unknown[]) => toastError(...a), success: (...a: unknown[]) => toastSuccess(...a) },
}));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: [], state: null, reconnect: () => {}, complete: true }),
}));
// The runner picker is its own component's subject: here it is one button that confirms with
// "any runner", which is what the real popover reports.
vi.mock("@/components/runners/runner-select-popover", () => ({
	RunnerSelectPopover: ({
		onConfirm,
		disabled,
	}: {
		trigger: ReactNode;
		disabled?: boolean;
		onConfirm: (runnerId: string | null) => void;
	}) => (
		<button type="button" disabled={disabled} onClick={() => onConfirm(null)}>
			Apply
		</button>
	),
}));

import { projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { PANE_JOB_ID as JOB_ID, paneJob, renderJobPane } from "./pane-harness";
const NO_ACCOUNT = "Connect a cloud account for this project before deploying.";

/** A finished PLAN of an environment: the state in which the pane offers Deploy. */
const PLAN = paneJob();
/** A failed PLAN: the state in which the pane offers Re-plan. */
const FAILED_PLAN = paneJob({ status: "FAILED", error_message: "plan failed" });

/** Renders the pane over a cache already holding what the server prefetched. */
function renderPage(job: Record<string, unknown> = PLAN) {
	return renderJobPane(job);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("Job pane — Deploy", () => {
	it("shows the refusal's own sentence, stays on the page, and leaves Apply usable", async () => {
		applyPlan.mockResolvedValue({ ok: false, error: { kind: "conflict", message: NO_ACCOUNT } });
		const user = userEvent.setup();
		renderPage();

		await user.click(screen.getByRole("button", { name: "Apply" }));

		await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith(NO_ACCOUNT));
		// The plan job and the runner only: the server reads the project and the environment from it.
		expect(applyPlan).toHaveBeenCalledWith({ planJobId: JOB_ID, runnerId: null });
		expect(toastSuccess).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled());
	});

	it("goes to the new deploy job when the apply is accepted, and refreshes the jobs reads", async () => {
		applyPlan.mockResolvedValue({ ok: true, data: { jobId: "job-deploy-9" } });
		const user = userEvent.setup();
		const { invalidate, onQueued } = renderPage();

		await user.click(screen.getByRole("button", { name: "Apply" }));

		await vi.waitFor(() => expect(onQueued).toHaveBeenCalledWith("job-deploy-9"));
		// The new job opens in the pane: the screen is the message, so no toast.
		expect(toastSuccess).not.toHaveBeenCalled();
		expect(toastError).not.toHaveBeenCalled();
		await vi.waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({ queryKey: orpc.jobs.key() }),
		);
	});

	it("cannot be pressed twice while the apply is in flight", async () => {
		let settle: (v: unknown) => void = () => {};
		applyPlan.mockReturnValue(new Promise((r) => (settle = r)));
		const user = userEvent.setup();
		renderPage();

		await user.click(screen.getByRole("button", { name: "Apply" }));
		await vi.waitFor(() => expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled());
		settle({ ok: true, data: { jobId: "job-deploy-9" } });
		expect(applyPlan).toHaveBeenCalledTimes(1);
	});
});

describe("Job pane — Re-plan", () => {
	it("asks first, naming the environment and the configuration the run uses; Cancel queues nothing", async () => {
		const user = userEvent.setup();
		renderPage(FAILED_PLAN);

		await user.click(screen.getByRole("button", { name: "Re-plan" }));

		// The click alone reaches nothing: the confirmation stands between it and the action.
		expect(rerunJob).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("Re-plan this job?");
		expect(dialog).toHaveTextContent("the environment staging of payments");
		expect(dialog).toHaveTextContent("the project's current configuration");

		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
		expect(rerunJob).not.toHaveBeenCalled();
	});

	it("re-queues the job once confirmed and selects the new one", async () => {
		rerunJob.mockResolvedValue({ ok: true, data: { id: "job-rerun-2" } });
		const user = userEvent.setup();
		const { onQueued } = renderPage(FAILED_PLAN);

		await user.click(screen.getByRole("button", { name: "Re-plan" }));
		const dialog = await screen.findByRole("alertdialog");
		await user.click(within(dialog).getByRole("button", { name: "Re-plan" }));

		expect(rerunJob).toHaveBeenCalledWith({ jobId: JOB_ID });
		await vi.waitFor(() => expect(onQueued).toHaveBeenCalledWith("job-rerun-2"));
		expect(toastSuccess).not.toHaveBeenCalled();
	});

	it("offers no Re-plan on a finished DESTROY", () => {
		renderPage({ ...FAILED_PLAN, job_type: "DESTROY" });
		expect(screen.queryByRole("button", { name: "Re-plan" })).not.toBeInTheDocument();
	});
});

// #6134: the header says which project and environment the job ran for. The breadcrumb cannot (a
// crumb is an ancestor route, and this route is under `~`) and is hidden below `md` anyway.
describe("Job pane — project context", () => {
	it("links the job's project and environment in the header", () => {
		renderPage();

		expect(screen.getByRole("link", { name: "payments" })).toHaveAttribute("href", projectHref("acme", "payments"));
		expect(screen.getByRole("link", { name: "staging" })).toHaveAttribute("href", "/acme/payments/environments");
	});
});
