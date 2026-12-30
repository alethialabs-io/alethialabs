// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `readPaneOpening` — what the job page's layout hands its route skeleton (RUBRIC B2): the job's tabs
// and the tab it opens on, read through the SAME `jobs.detail` key the page prefetches, so the page's
// read in the same request is a cache hit; and null, never a throw, for anything it could not read.

import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

vi.mock("server-only", () => ({}));
/** One faked read: what the procedure answers for an id. */
type Read = (input: { id: string }) => Promise<unknown>;
const detail = vi.fn<Read>();
const review = vi.fn<Read>();
const reads: Record<string, Mock<Read>> = {
	detail,
	approvalReview: review,
	logsHead: vi.fn<Read>(() => Promise.resolve(null)),
	changes: vi.fn<Read>(() => Promise.resolve(null)),
	status: vi.fn<Read>(() => Promise.resolve({ status: "SUCCESS" })),
};
/** A read procedure's TanStack helpers, keyed as the real utilities key it. */
const procedure = (name: string) => ({
	queryKey: ({ input }: { input: { id: string } }) => ["jobs", name, input],
	queryOptions: ({ input }: { input: { id: string } }) => ({
		queryKey: ["jobs", name, input],
		queryFn: () => reads[name](input),
	}),
});
/** One page of the list as the read answers it: the attention group's rows, by id. */
type ListPage = { nextCursor: string | null; pinned: { attention: { row: { id: string } }[] } | null };
const listRead = vi.fn<(input: unknown) => Promise<ListPage>>();
/** The list's infinite helpers, shaped as the real utilities shape them for `prefetchInfiniteQuery`. */
const pageProcedure = {
	infiniteOptions: (o: { input: (cursor: string | null) => unknown; initialPageParam: null; getNextPageParam: (last: ListPage) => string | null }) => ({
		queryKey: ["jobs", "page"],
		queryFn: ({ pageParam }: { pageParam: string | null }) => listRead(o.input(pageParam)),
		initialPageParam: o.initialPageParam,
		getNextPageParam: o.getNextPageParam,
	}),
};
vi.mock("@/lib/rpc/server", () => ({
	serverOrpc: () => ({
		jobs: {
			page: pageProcedure,
			detail: procedure("detail"),
			approvalReview: procedure("approvalReview"),
			logsHead: procedure("logsHead"),
			changes: procedure("changes"),
			status: procedure("status"),
		},
	}),
}));

import { prefetchJobPane, prefetchJobsRoute, readDefaultOpening, readPaneOpening } from "@/components/jobs/jobs-prefetch";

const ID = "11111111-1111-4111-8111-111111111111";

/** A finished plan with resources; `approval` decides whether a request waits. */
function job(approval: { status: string; expires_at: string; consumed_job_id?: string | null } | null, jobType = "PLAN") {
	return {
		id: ID,
		job_type: jobType,
		status: "SUCCESS",
		project_id: "p",
		environment_id: "e",
		plan_job_id: null,
		destroy_plan: false,
		execution_metadata: { plan_result: { resource_changes: [] } },
		approval,
	};
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeEach(() => {
	listRead.mockReset();
	for (const read of Object.values(reads)) read.mockClear();
	detail.mockReset();
	review.mockReset();
});

const WAITING = { status: "pending", expires_at: "2099-01-01T00:00:00.000Z" };

/** A review whose request carries `note`. */
const reviewWith = (note: string | null) => ({ sheet: { approval: { note } }, window_minutes: 60 });

describe("readPaneOpening", () => {
	it("a request that waits opens on Approval, with the note box when its request carries a note", async () => {
		detail.mockResolvedValue(job(WAITING));
		review.mockResolvedValue(reviewWith("Opened by an agent."));
		expect(await readPaneOpening(client(), ID)).toEqual({ tabs: ["changes", "log", "approval", "details"], tab: "approval", note: true });
		review.mockResolvedValue(reviewWith(null));
		expect(await readPaneOpening(client(), ID)).toMatchObject({ tab: "approval", note: false });
	});

	it("a review that cannot be read still opens on Approval, without the note box", async () => {
		detail.mockResolvedValue(job(WAITING));
		review.mockRejectedValue(new Error("down"));
		expect(await readPaneOpening(client(), ID)).toEqual({ tabs: ["changes", "log", "approval", "details"], tab: "approval", note: false });
	});

	it("a finished plan with nothing waiting opens on Changes", async () => {
		detail.mockResolvedValue(job(null));
		expect(await readPaneOpening(client(), ID)).toEqual({ tabs: ["changes", "log", "details"], tab: "changes", note: false });
		// Nothing waits, so the review is never read.
		expect(review).not.toHaveBeenCalled();
	});

	it("leaves the answer in the cache the page's prefetch reads, so the page does not read it again", async () => {
		detail.mockResolvedValue(job(null));
		const qc = client();
		await readPaneOpening(qc, ID);
		expect(qc.getQueryData(["jobs", "detail", { id: ID }])).toMatchObject({ id: ID });
		await qc.prefetchQuery({ queryKey: ["jobs", "detail", { id: ID }], queryFn: () => detail({ id: ID }), staleTime: 30_000 });
		expect(detail).toHaveBeenCalledTimes(1);
	});

	it("is null for a job the reader cannot see, and for a read that failed", async () => {
		detail.mockResolvedValue(null);
		expect(await readPaneOpening(client(), ID)).toBeNull();
		// A read that fails: the client's fetch rejects, as it does when the procedure throws.
		const failing = client();
		vi.spyOn(failing, "fetchQuery").mockImplementation(() => Promise.reject(new Error("down")));
		expect(await readPaneOpening(failing, ID)).toBeNull();
	});

	it("does not read an id that cannot be a job", async () => {
		expect(await readPaneOpening(client(), "not-a-job")).toBeNull();
		expect(detail).not.toHaveBeenCalled();
	});
});

// RUBRIC B1, dev run 52205508524: a job page whose request waits opens on the Approval tab, and its
// server render was the tab's skeleton because the review was a client read. The pane prefetch reads
// it whenever the pane opens on that tab — and only then.
describe("prefetchJobPane", () => {
	it("reads the request's review when the pane opens on the Approval tab", async () => {
		detail.mockResolvedValue(job(WAITING));
		review.mockResolvedValue(reviewWith(null));
		const qc = client();
		await prefetchJobPane(qc, ID);
		expect(qc.getQueryData(["jobs", "approvalReview", { id: ID }])).toEqual(reviewWith(null));
	});

	it("reads it for a link's ?tab=approval too, and not for a pane that opens elsewhere", async () => {
		const decided = { status: "approved", expires_at: "2099-01-01T00:00:00.000Z" };
		detail.mockResolvedValue(job(decided));
		review.mockResolvedValue(reviewWith(null));
		await prefetchJobPane(client(), ID);
		expect(review).not.toHaveBeenCalled();
		await prefetchJobPane(client(), ID, "approval");
		expect(review).toHaveBeenCalledTimes(1);
	});

	it("never reads a review for a job with no request", async () => {
		detail.mockResolvedValue(job(null));
		await prefetchJobPane(client(), ID, "approval");
		expect(review).not.toHaveBeenCalled();
	});

	it("reads the status of the run a plan's request started, which the tab's Run step shows", async () => {
		const RUN = "22222222-2222-4222-8222-222222222222";
		detail.mockResolvedValue(job({ status: "consumed", expires_at: "2099-01-01T00:00:00.000Z", consumed_job_id: RUN }));
		review.mockResolvedValue(reviewWith(null));
		const qc = client();
		await prefetchJobPane(qc, ID, "approval");
		expect(qc.getQueryData(["jobs", "status", { id: RUN }])).toEqual({ status: "SUCCESS" });
	});
});

// The default view (Jobs final design): the list route opens the top "Needs attention" job from its
// first paint, so the server names that job and prefetches its pane (components/jobs/workspace/auto-open.ts).
describe("prefetchJobsRoute", () => {
	const OTHER = "22222222-2222-4222-8222-222222222222";
	/** A link's query string. */
	const link = (query: Record<string, string>) => ({ get: (name: string) => query[name] ?? null });

	it("names the top attention job of the first page and prefetches its pane", async () => {
		listRead.mockResolvedValue({ nextCursor: null, pinned: { attention: [{ row: { id: ID } }, { row: { id: OTHER } }] } });
		detail.mockResolvedValue(job(null));
		const qc = client();
		expect(await prefetchJobsRoute(qc, link({}))).toBe(ID);
		expect(qc.getQueryData(["jobs", "detail", { id: ID }])).toMatchObject({ id: ID });
	});

	it("names nothing and reads no pane when nothing needs attention, or when the list read failed", async () => {
		listRead.mockResolvedValue({ nextCursor: null, pinned: { attention: [] } });
		expect(await prefetchJobsRoute(client(), link({}))).toBeNull();
		listRead.mockRejectedValue(new Error("down"));
		expect(await prefetchJobsRoute(client(), link({}))).toBeNull();
		expect(detail).not.toHaveBeenCalled();
	});

	it("a link that names its job wins: that pane is read and no default is named", async () => {
		listRead.mockResolvedValue({ nextCursor: null, pinned: { attention: [{ row: { id: ID } }] } });
		detail.mockResolvedValue(job(null));
		expect(await prefetchJobsRoute(client(), link({ job: OTHER }))).toBeNull();
		expect(detail).toHaveBeenCalledWith({ id: OTHER });
		expect(detail).not.toHaveBeenCalledWith({ id: ID });
	});
});

describe("readDefaultOpening", () => {
	it("is the top attention job's opening, for the list skeleton's pane", async () => {
		listRead.mockResolvedValue({ nextCursor: null, pinned: { attention: [{ row: { id: ID } }] } });
		detail.mockResolvedValue(job(WAITING));
		review.mockResolvedValue(reviewWith(null));
		expect(await readDefaultOpening(client())).toEqual({ tabs: ["changes", "log", "approval", "details"], tab: "approval", note: false });
	});

	it("is null when nothing needs attention, so the skeleton's pane stays empty", async () => {
		listRead.mockResolvedValue({ nextCursor: null, pinned: { attention: [] } });
		expect(await readDefaultOpening(client())).toBeNull();
	});
});
