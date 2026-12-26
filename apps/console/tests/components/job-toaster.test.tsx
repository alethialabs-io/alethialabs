// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job-outcome toast driver (feedback system, #10094; SPEC §2 rows 10–12). What must hold: no
// toast while a job runs; only the viewer's own jobs; nothing while a jobs page shows them; once
// finished, success and cancelled as `notify.done`, failure as `notify.problem`, each with View job
// and one subject per job; pre-existing jobs and repeated snapshots never say anything.

import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobWithMeta } from "@/app/server/actions/jobs";
import { JobToaster } from "@/components/shell/job-toaster";
import { jobsPageShowing } from "@/hooks/use-job-toasts";
import { makeJob } from "../fixtures/jobs";

// --- mocks ------------------------------------------------------------------

const h = vi.hoisted(() => ({
	done: vi.fn(),
	problem: vi.fn(),
	push: vi.fn(),
	pathname: "/acme/~/overview",
	viewerId: "user-1" as string | null,
	useRecentJobsQuery: vi.fn(),
	track: vi.fn(),
}));
vi.mock("@repo/ui/notify", () => ({ notify: { done: h.done, problem: h.problem } }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	usePathname: () => h.pathname,
	useRouter: () => ({ push: h.push }),
}));
vi.mock("@/components/providers/viewer-provider", () => ({
	useViewer: () => ({ viewer: h.viewerId ? { id: h.viewerId } : null, isPending: false }),
}));
vi.mock("@/lib/query/use-jobs-query", () => ({
	useRecentJobsQuery: () => h.useRecentJobsQuery(),
}));
vi.mock("@/lib/analytics/track", () => ({ track: h.track }));

// --- helpers ----------------------------------------------------------------

/** Renders the driver against an initial snapshot; returns a `snapshot` that feeds the next one. */
function mount(initial: JobWithMeta[] | undefined) {
	h.useRecentJobsQuery.mockReturnValue({ data: initial });
	const utils = render(<JobToaster />);
	return {
		/** Feeds the next jobs snapshot and re-runs the driver effect. */
		snapshot(next: JobWithMeta[] | undefined) {
			h.useRecentJobsQuery.mockReturnValue({ data: next });
			utils.rerender(<JobToaster />);
		},
	};
}

/** Every message said, of either kind. */
function said(): unknown[][] {
	return [...h.done.mock.calls, ...h.problem.mock.calls];
}

beforeEach(() => {
	h.done.mockClear();
	h.problem.mockClear();
	h.push.mockClear();
	h.track.mockClear();
	h.pathname = "/acme/~/overview";
	h.viewerId = "user-1";
});

// --- tests ------------------------------------------------------------------

describe("useJobToasts (JobToaster)", () => {
	it("is silent while seeding the baseline", () => {
		mount([makeJob({ id: "a", status: "PROCESSING" }), makeJob({ id: "b", status: "SUCCESS" })]);
		expect(said()).toEqual([]);
	});

	it("never says a pre-existing job, even as it finishes", () => {
		const t = mount([makeJob({ id: "a", status: "PROCESSING" })]);
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]);
		expect(said()).toEqual([]);
	});

	it("says nothing while a job runs: there is no spinner toast", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "QUEUED" })]);
		t.snapshot([makeJob({ id: "a", status: "CLAIMED" })]);
		t.snapshot([makeJob({ id: "a", status: "PROCESSING" })]);
		expect(said()).toEqual([]);
	});

	it("says a success once, with View job, on the job's subject", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "QUEUED" })]);
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]);
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]);
		expect(h.done).toHaveBeenCalledTimes(1);
		const [sentence, options] = h.done.mock.calls[0] ?? [];
		expect(sentence).toBe("Deploy complete — web · production.");
		expect(options.subject).toBe("job-a");
		options.view.onSelect();
		expect(h.push).toHaveBeenCalledWith("/acme/~/jobs/a");
	});

	it("says a failure as a problem, without the raw error", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "PROCESSING" })]);
		t.snapshot([makeJob({ id: "a", status: "FAILED", error_message: "boom".repeat(80) })]);
		expect(h.done).not.toHaveBeenCalled();
		expect(h.problem).toHaveBeenCalledTimes(1);
		const [sentence, options] = h.problem.mock.calls[0] ?? [];
		expect(sentence).toBe("Deploy failed — web · production.");
		expect(options.subject).toBe("job-a");
		expect(options.view).toBeDefined();
	});

	it("says a cancelled job as done", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "CANCELLED" })]);
		expect(h.done).toHaveBeenCalledWith("Deploy cancelled — web · production.", expect.objectContaining({ subject: "job-a" }));
		expect(h.problem).not.toHaveBeenCalled();
	});

	it("says nothing about a teammate's job", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "SUCCESS", user_id: "user-2" })]);
		t.snapshot([makeJob({ id: "b", status: "FAILED", user_id: "user-2" })]);
		expect(said()).toEqual([]);
	});

	it("says nothing until the viewer is known", () => {
		h.viewerId = null;
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]);
		expect(said()).toEqual([]);
	});

	it("says nothing while a jobs page shows the job in place", () => {
		h.pathname = "/acme/~/jobs";
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]);
		h.pathname = "/acme/~/jobs/b";
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" }), makeJob({ id: "b", status: "FAILED" })]);
		expect(said()).toEqual([]);
	});

	it("still counts the viewer's own deploy outcome when no toast says it", () => {
		h.pathname = "/acme/~/jobs/a";
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", job_type: "DEPLOY", status: "SUCCESS" })]);
		expect(h.track).toHaveBeenCalledWith("deploy_succeeded", expect.objectContaining({ jobId: "a" }));
	});

	it("ignores internal/background job types entirely", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", job_type: "DETECT_DRIFT", status: "SUCCESS" })]);
		t.snapshot([makeJob({ id: "b", job_type: "ANALYZE_REPO", status: "FAILED" })]);
		expect(said()).toEqual([]);
	});

	it("says the genuinely-first job when the first snapshot was empty (regression)", () => {
		const t = mount(undefined); // query not settled
		t.snapshot([]); // first settled snapshot is empty → baseline
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]); // first ever job
		expect(h.done).toHaveBeenCalledTimes(1);
	});

	it("a job that leaves the feed while running is never said, even if it comes back finished later", () => {
		const t = mount([]);
		t.snapshot([makeJob({ id: "a", status: "PROCESSING" })]);
		t.snapshot([]);
		expect(said()).toEqual([]);
		// It is forgotten, not remembered as seen: its outcome is new information when it returns.
		t.snapshot([makeJob({ id: "a", status: "SUCCESS" })]);
		expect(h.done).toHaveBeenCalledTimes(1);
	});
});

describe("jobsPageShowing", () => {
	it("is the jobs list and a job's page, and nothing else", () => {
		expect(jobsPageShowing("/acme/~/jobs")).toBe(true);
		expect(jobsPageShowing("/acme/~/jobs/abc")).toBe(true);
		expect(jobsPageShowing("/acme/~/jobsearch")).toBe(false);
		expect(jobsPageShowing("/acme/web/architecture")).toBe(false);
		expect(jobsPageShowing(null)).toBe(false);
	});
});
