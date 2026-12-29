// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6350 — the job's skeleton must be the page's shape (RUBRIC B2). Since the Jobs final design the
// job is a pane: beside the list on `/~/jobs?job=`, and on its own page (`/~/jobs/<id>`) beside the
// list's 56px rail. What is pinned here, jsdom having no layout, is the STRUCTURE:
//
// 1. A navigation to a job paints the job's skeleton, not the list's: `~/jobs/loading.tsx` once
//    wrapped every segment under `~/jobs`, `[id]` included; the list now lives in the `(list)` group.
// 2. The page skeleton is the rail beside the pane's own loading form, inside the workspace's frame.
// 3. The pane's header draws the same two lines and the same tab row as its skeleton, and the
//    pane's payloads are buttons that open a dialog — or one line saying the job recorded none.

import fs from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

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
vi.mock("@/app/server/actions/jobs", () => ({ applyPlan: vi.fn(), cancelJob: vi.fn(), rerunJob: vi.fn() }));
vi.mock("@/app/server/actions/canvas-writes", () => ({ planEnvironmentAction: vi.fn() }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme", id: JOB_ID }),
	usePathname: () => "/acme/~/jobs",
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
	notFound: () => {
		throw new Error("notFound");
	},
}));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: [], state: null, reconnect: () => {}, complete: true }),
}));

import JobDetailLoading from "@/app/(private)/[org]/~/jobs/[id]/loading";
import { JobPane } from "@/components/jobs/workspace/job-pane";
import { PaneOpeningProvider } from "@/components/jobs/workspace/pane-opening";
import { orpc } from "@/lib/rpc/client";

const JOB_ID = "11111111-1111-4111-8111-111111111111";

/** A finished plan with NEITHER payload. */
const BARE_JOB = {
	id: JOB_ID,
	job_type: "PLAN",
	status: "SUCCESS",
	project_id: "proj-1",
	environment_id: "env-1",
	project_name: "payments",
	project_slug: "payments",
	environment_name: "staging",
	environment_stage: "staging",
	cluster_id: null,
	cloud_identity_id: null,
	plan_job_id: null,
	destroy_plan: false,
	initiated_by: "user",
	user_id: "user-1",
	runner: null,
	runner_id: null,
	created_at: null,
	started_at: null,
	completed_at: null,
	error_message: null,
	config_snapshot: null,
	execution_metadata: null,
	approval: null,
	can: { cancel: true, rerun: true, deploy: true, plan: true },
};

/** Renders the pane on its Details tab over a cache already holding what the server prefetched. */
function renderDetails(job: Record<string, unknown>) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(orpc.jobs.detail.queryKey({ input: { id: JOB_ID } }), job as never);
	client.setQueryData(orpc.jobs.logsHead.queryKey({ input: { id: JOB_ID } }), { lines: [], lastId: 0, final: true });
	client.setQueryData(orpc.jobs.changes.queryKey({ input: { id: JOB_ID } }), null);
	return render(
		<QueryClientProvider client={client}>
			<JobPane
				jobId={JOB_ID}
				org="acme"
				focus
				tab="details"
				onTab={() => {}}
				confirm={null}
				onConfirm={() => {}}
				onToggleFocus={() => {}}
				onClose={() => {}}
				onQueued={() => {}}
				authorLabel={(id) => id}
			/>
		</QueryClientProvider>,
	);
}

describe("the job page's skeleton", () => {
	it("is the rail beside the pane's loading form, busy and inert", () => {
		const { container } = render(<JobDetailLoading />);
		const root = container.querySelector('[data-slot="job-detail-skeleton"]');
		expect(root?.getAttribute("aria-busy")).toBe("true");
		expect(root?.hasAttribute("inert")).toBe(true);
		expect(container.querySelector('[data-slot="jobs-rail-skeleton"]')).not.toBeNull();
		expect(container.querySelector('[data-slot="job-pane-skeleton"]')).not.toBeNull();
	});

	it("is never a spinner", () => {
		const { container } = render(<JobDetailLoading />);
		expect(container.querySelector(".animate-spin")).toBeNull();
	});

	// RUBRIC B2, measured by the behaviour audit (run 52149859319): a request that waits opens on four
	// steps side by side, and the skeleton drew one column of text lines over them.
	it("draws the job's own tabs and, for a request that waits, the Approval tab's four steps", () => {
		const { container } = render(
			<PaneOpeningProvider opening={{ tabs: ["log", "approval", "details"], tab: "approval", note: false }}>
				<JobDetailLoading />
			</PaneOpeningProvider>,
		);
		const pane = container.querySelector('[data-slot="job-pane-skeleton"]');
		expect(pane?.getAttribute("data-tab")).toBe("approval");
		expect(pane?.querySelectorAll('[data-part="tabs"] > [data-slot="skeleton"]')).toHaveLength(3);
		const steps = container.querySelector('[data-slot="approval-tab-skeleton"] [data-part="steps"]');
		expect(steps?.children).toHaveLength(4);
		// The same grid as the review's own steps (`ApprovalReview`'s <ol>): two by two, four from `sm`.
		expect(steps?.className).toContain("grid-cols-2");
		expect(steps?.className).toContain("sm:grid-cols-4");
	});

	// RUBRIC B2, dev run 52205508524: the request's note sits above the steps, and a skeleton without it
	// put the four steps where the note lands (0.037 against 0.02). Whether there is one is the layout's
	// read, so it is drawn exactly when the opening says so — since the fidelity pass (JOB-8) as the
	// quoted sentence and its caption, two lines, not a dashed box.
	it("draws the requester's note box above the steps exactly when the request carries a note", () => {
		const withNote = render(
			<PaneOpeningProvider opening={{ tabs: ["log", "approval", "details"], tab: "approval", note: true }}>
				<JobDetailLoading />
			</PaneOpeningProvider>,
		);
		const tab = withNote.container.querySelector('[data-slot="approval-tab-skeleton"]');
		const note = tab?.querySelector('[data-part="note"]');
		expect(note?.children).toHaveLength(2);
		expect(note?.className).not.toContain("border");
		// Above the steps, as the review draws it.
		expect(Array.from(tab?.children ?? []).indexOf(note ?? document.body)).toBeLessThan(
			Array.from(tab?.children ?? []).findIndex((c) => c.getAttribute("data-part") === "steps"),
		);
		withNote.unmount();

		const without = render(
			<PaneOpeningProvider opening={{ tabs: ["log", "approval", "details"], tab: "approval", note: false }}>
				<JobDetailLoading />
			</PaneOpeningProvider>,
		);
		expect(without.container.querySelector('[data-slot="approval-tab-skeleton"] [data-part="note"]')).toBeNull();
	});

	it("draws the steps as the review's one strip of three-line cells, not bare bars", () => {
		const { container } = render(
			<PaneOpeningProvider opening={{ tabs: ["log", "approval", "details"], tab: "approval", note: false }}>
				<JobDetailLoading />
			</PaneOpeningProvider>,
		);
		const steps = container.querySelectorAll('[data-slot="approval-tab-skeleton"] [data-part="steps"] > div');
		expect(steps).toHaveLength(4);
		expect(container.querySelector('[data-slot="approval-tab-skeleton"] [data-part="steps"]')?.className).toContain("rounded-lg border");
		for (const step of steps) {
			expect(step.className).toContain("bg-surface px-3 pt-2.5 pb-3");
			expect(step.children).toHaveLength(3);
		}
	});

	it("draws text lines for a job that opens on another tab", () => {
		const { container } = render(
			<PaneOpeningProvider opening={{ tabs: ["log", "details"], tab: "log", note: false }}>
				<JobDetailLoading />
			</PaneOpeningProvider>,
		);
		expect(container.querySelector('[data-slot="job-pane-skeleton"]')?.getAttribute("data-tab")).toBe("log");
		expect(container.querySelector('[data-slot="approval-tab-skeleton"]')).toBeNull();
	});

	it("without an opening (the job could not be read) is the full tab row over text lines", () => {
		const { container } = render(<JobDetailLoading />);
		expect(container.querySelectorAll('[data-part="tabs"] > [data-slot="skeleton"]')).toHaveLength(4);
		expect(container.querySelector('[data-slot="approval-tab-skeleton"]')).toBeNull();
	});
});

describe("the pane's payloads", () => {
	it("a job with no payloads says so, rather than offering an empty dialog", () => {
		renderDetails(BARE_JOB);
		expect(screen.getByText("No configuration snapshot was recorded for this job.")).toBeInTheDocument();
		expect(screen.getByText("No execution metadata was recorded for this job.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "View all inputs" })).toBeNull();
	});

	it("a recorded payload opens in a dialog with Copy, Download and Close", async () => {
		const user = userEvent.setup();
		renderDetails({ ...BARE_JOB, config_snapshot: { region: "eu-west-1" } });
		await user.click(screen.getByRole("button", { name: "View all inputs" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveTextContent('"region": "eu-west-1"');
		for (const name of ["Copy", "Download", "Close"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
	});
});

describe("which skeleton a navigation paints", () => {
	const JOBS = path.resolve(__dirname, "../../../app/(private)/[org]/~/jobs");

	it("no loading boundary sits directly in ~/jobs, where it would wrap the job route too", () => {
		expect(fs.existsSync(path.join(JOBS, "loading.tsx"))).toBe(false);
	});

	it("the list's skeleton and page share the (list) group, and the job route has its own", () => {
		expect(fs.existsSync(path.join(JOBS, "(list)", "loading.tsx"))).toBe(true);
		expect(fs.existsSync(path.join(JOBS, "(list)", "page.tsx"))).toBe(true);
		expect(fs.existsSync(path.join(JOBS, "[id]", "loading.tsx"))).toBe(true);
	});
});
