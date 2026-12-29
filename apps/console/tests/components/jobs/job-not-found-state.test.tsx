// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One answer for a job that is not there (R6 D-25), however the address was wrong. An id that
// cannot be a job is refused by `page.tsx` with notFound(); a well-formed id whose read settles with
// no job the reader can see — absent and invisible alike — is handed to notFound() by `JobPane` on the page route
// (#7875). Both therefore render the segment's `not-found.tsx`: `[ 404 ]`, "Nothing here.", the job
// reason line, and the one way back, to this organization's jobs. This pins the boundary's copy and
// exit, and pins that the detail page reaches it only on a definitive not-found.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const { notFound } = vi.hoisted(() => ({
	notFound: vi.fn(() => {
		throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
	}),
}));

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
vi.mock("@/app/server/actions/canvas-writes", () => ({ planEnvironmentAction: vi.fn() }));
vi.mock("next/navigation", () => ({
	notFound,
	useParams: () => ({ org: "acme", id: JOB_ID }),
	usePathname: () => "/acme/~/jobs",
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/server/actions/jobs", () => ({ applyPlan: vi.fn(), cancelJob: vi.fn(), rerunJob: vi.fn() }));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: [], state: null, reconnect: () => {}, complete: true }),
}));

import JobNotFound from "@/app/(private)/[org]/~/jobs/[id]/not-found";
import { JobPane } from "@/components/jobs/workspace/job-pane";
import { orpc } from "@/lib/rpc/client";

const JOB_ID = "00000000-0000-4000-8000-000000000000";

/** Renders the job as a page (the pane in focus) over a cache whose job read has SETTLED to `job`. */
function renderDetail(job: null) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(orpc.jobs.detail.queryKey({ input: { id: JOB_ID } }), job);
	client.setQueryData(orpc.jobs.logsHead.queryKey({ input: { id: JOB_ID } }), { lines: [], lastId: 0, final: true });
	client.setQueryData(orpc.jobs.changes.queryKey({ input: { id: JOB_ID } }), null);
	return render(
		<QueryClientProvider client={client}>
			<JobPane
				jobId={JOB_ID}
				org="acme"
				focus
				tab={null}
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

describe("the job not-found answer", () => {
	it("the route's not-found.tsx is the 404 form with the job reason line and one exit, for the organization in the address", () => {
		render(<JobNotFound />);
		expect(screen.getByText("404", { exact: true })).toBeInTheDocument();
		expect(screen.getByRole("heading", { name: "Nothing here." })).toBeInTheDocument();
		expect(
			screen.getByText("This job doesn't exist, or it belongs to another organization.", { exact: true }),
		).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Back to jobs" })).toHaveAttribute("href", "/acme/~/jobs");
		expect(screen.queryByRole("link", { name: /go home/i })).toBeNull();
	});

	it("a well-formed id whose read settles with no job hands the page to that boundary", () => {
		// React reports the thrown digest to the console on its way to the boundary; that is the
		// mechanism, not a failure, so it is silenced for this render only.
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(() => renderDetail(null)).toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
		quiet.mockRestore();
		// React re-renders once after a render throws before giving up, so it may be called twice.
		expect(notFound).toHaveBeenCalled();
		// No second rendering of the not-found state inside the page.
		expect(screen.queryByText("Job not found.")).toBeNull();
	});
});
