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
import { beforeEach, describe, expect, it, vi } from "vitest";

const applyPlan = vi.fn();
const rerunJob = vi.fn();
const push = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();

// The pane reads the viewer, which follows the live session. Left real, better-auth's session atom
// mounts here and unmounts on nanostores' delayed timer, which can fire after the file's jsdom window
// is gone: `target.removeEventListener is not a function`, an unhandled error that fails the shard
// although every test passed (queue run 52583318226). A session that never answers is all this file
// needs. `get` returns ONE object: `useSyncExternalStore` re-renders whenever the snapshot is a new one.
const PENDING_SESSION = vi.hoisted(() => ({ data: null, isPending: true, error: null, settled: false }));
vi.mock("@/lib/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/client")>()),
	liveSession: {
		subscribe: () => () => {},
		get: () => PENDING_SESSION,
		onPossibleChange: () => () => {},
	},
}));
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
/** The log rows the pane streams; a test sets them to put a running job in a phase. */
let streamLogs: { id: number; log_chunk: string; stream_type: string; created_at: string }[] = [];
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: streamLogs, state: null, reconnect: () => {}, complete: false }),
}));
// The org's runners, as the Deploy dialog's "Run it on" list reads them: one online, one offline.
vi.mock("@/lib/query/use-runners-query", () => ({
	useRunnersQuery: () => ({
		data: {
			runners: [
				{ id: "runner-a", name: "eu-runner", status: "ONLINE", is_default: false },
				{ id: "runner-b", name: "old-runner", status: "OFFLINE", is_default: false },
			],
		},
		isError: false,
		refetch: vi.fn(),
	}),
}));

import { projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { PANE_JOB_ID as JOB_ID, paneJob, renderJobPane } from "./pane-harness";

/**
 * The header's Re-plan. A failed job's verdict repeats it beside Go to line N (the approved mockup's
 * `.verdict2`), and the header's comes first in the document.
 */
function headerReplan(): HTMLElement {
	const [first] = screen.getAllByRole("button", { name: "Re-plan" });
	if (!first) throw new Error("no Re-plan button");
	return first;
}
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
	streamLogs = [];
});

/** A running deploy whose log has reached `phase`, with `applied` of three resources applied. */
function runningDeploy(phase: string, stage = "production", applied = 1) {
	streamLogs = [{ id: 1, log_chunk: `::phase ${phase} 2026-12-26T13:00:00Z\n`, stream_type: "SYSTEM", created_at: "2026-12-26T13:00:00Z" }];
	const states = ["applied", "applying", "pending"].map((state, i) => (i < applied ? "applied" : state));
	return paneJob({
		job_type: "DEPLOY",
		status: "PROCESSING",
		environment_stage: stage,
		plan_job_id: "22222222-2222-4222-8222-222222222222",
		execution_metadata: {
			apply_result: { resources: ["a.one", "a.two", "a.three"].map((address, i) => ({ address, state: states[i] })) },
		},
	});
}

describe("Job pane — Cancel", () => {
	it("a queued job: nothing has changed, and the safe button keeps it queued", async () => {
		const user = userEvent.setup();
		renderPage(paneJob({ job_type: "DEPLOY", status: "QUEUED" }));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("never runs");
		expect(within(dialog).getByRole("button", { name: "Keep it queued" })).toBeInTheDocument();
	});

	it("before any apply: a plan only reads, and the safe button keeps it running", async () => {
		const user = userEvent.setup();
		renderPage(runningDeploy("plan"));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("a plan only reads");
		expect(within(dialog).getByRole("button", { name: "Keep it running" })).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Cancel job" })).toBeEnabled();
	});

	it("mid-apply in production: says what is applied and in progress, and asks for the acknowledgement first", async () => {
		const user = userEvent.setup();
		renderPage(runningDeploy("apply"));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("Cancel this deploy?");
		expect(dialog).toHaveTextContent("1 of 3 resources");
		expect(dialog).toHaveTextContent("a.two");
		const confirm = within(dialog).getByRole("button", { name: "Cancel deploy" });
		expect(confirm).toBeDisabled();
		await user.click(within(dialog).getByRole("checkbox"));
		expect(confirm).toBeEnabled();
	});

	it("mid-apply outside production: the facts, and no acknowledgement to tick", async () => {
		const user = userEvent.setup();
		renderPage(runningDeploy("apply", "staging"));
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
		expect(within(dialog).getByRole("button", { name: "Cancel deploy" })).toBeEnabled();
	});
});

/** Opens the Deploy dialog from the header and returns it. */
async function openDeploy(user: ReturnType<typeof userEvent.setup>) {
	await user.click(screen.getByRole("button", { name: "Deploy…" }));
	return screen.findByRole("dialog");
}

describe("Job pane — Deploy", () => {
	it("asks first: the click alone deploys nothing, and the dialog opens on its safe button", async () => {
		const user = userEvent.setup();
		renderPage();

		const dialog = await openDeploy(user);
		expect(applyPlan).not.toHaveBeenCalled();
		expect(dialog).toHaveTextContent("Your click is the approval");
		expect(within(dialog).getByRole("button", { name: "Not now" })).toHaveFocus();
	});

	it("lists where it can run: any runner by default, an offline one shown but not choosable", async () => {
		const user = userEvent.setup();
		renderPage();

		const dialog = await openDeploy(user);
		expect(within(dialog).getByRole("radio", { name: /Any available runner/ })).toBeChecked();
		expect(within(dialog).getByRole("radio", { name: /old-runner/ })).toBeDisabled();
		expect(dialog).toHaveTextContent("Offline, so it can't take the plan");
		await user.click(within(dialog).getByRole("radio", { name: /eu-runner/ }));
		applyPlan.mockResolvedValue({ ok: true, data: { jobId: "job-deploy-9" } });
		await user.click(within(dialog).getByRole("button", { name: "Deploy" }));
		expect(applyPlan).toHaveBeenCalledWith({ planJobId: JOB_ID, runnerId: "runner-a" });
	});

	it("shows the refusal's own sentence, stays on the page, and leaves Deploy usable", async () => {
		applyPlan.mockResolvedValue({ ok: false, error: { kind: "conflict", message: NO_ACCOUNT } });
		const user = userEvent.setup();
		renderPage();

		const dialog = await openDeploy(user);
		await user.click(within(dialog).getByRole("button", { name: "Deploy" }));

		await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith(NO_ACCOUNT));
		// The plan job and the runner only: the server reads the project and the environment from it.
		expect(applyPlan).toHaveBeenCalledWith({ planJobId: JOB_ID, runnerId: null });
		expect(toastSuccess).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(within(dialog).getByRole("button", { name: "Deploy" })).toBeEnabled());
	});

	it("goes to the new deploy job when accepted, offers the way back, and refreshes the jobs reads", async () => {
		applyPlan.mockResolvedValue({ ok: true, data: { jobId: "job-deploy-9" } });
		const user = userEvent.setup();
		const { invalidate, onQueued } = renderPage();

		const dialog = await openDeploy(user);
		await user.click(within(dialog).getByRole("button", { name: "Deploy" }));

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

		const dialog = await openDeploy(user);
		await user.click(within(dialog).getByRole("button", { name: "Deploy" }));
		await vi.waitFor(() => expect(within(dialog).getByRole("button", { name: "Queuing…" })).toBeDisabled());
		settle({ ok: true, data: { jobId: "job-deploy-9" } });
		expect(applyPlan).toHaveBeenCalledTimes(1);
	});
});

describe("Job pane — Re-plan", () => {
	it("asks first, naming the environment and the configuration the run uses; Cancel queues nothing", async () => {
		const user = userEvent.setup();
		renderPage(FAILED_PLAN);

		await user.click(headerReplan());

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

		await user.click(headerReplan());
		const dialog = await screen.findByRole("alertdialog");
		await user.click(within(dialog).getByRole("button", { name: "Re-plan" }));

		expect(rerunJob).toHaveBeenCalledWith({ jobId: JOB_ID });
		await vi.waitFor(() => expect(onQueued).toHaveBeenCalledWith("job-rerun-2"));
		expect(toastSuccess).not.toHaveBeenCalled();
	});

	it("says whether the design moved since this job, and where the new plan runs", async () => {
		const user = userEvent.setup();
		renderJobPane(FAILED_PLAN, { designSince: { writes: 2, last_at: new Date(Date.now() - 3_600_000).toISOString() } });

		await user.click(headerReplan());
		const facts = within(await screen.findByRole("alertdialog")).getByRole("region", { name: "What the new plan uses" });
		expect(facts).toHaveTextContent("Saved 2 times since this job");
		expect(facts).toHaveTextContent("Any available runner");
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
