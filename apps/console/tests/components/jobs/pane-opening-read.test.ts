// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `readPaneOpening` — what the job page's layout hands its route skeleton (RUBRIC B2): the job's tabs
// and the tab it opens on, read through the SAME `jobs.detail` key the page prefetches, so the page's
// read in the same request is a cache hit; and null, never a throw, for anything it could not read.

import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const detail = vi.fn();
vi.mock("@/lib/rpc/server", () => ({
	serverOrpc: () => ({
		jobs: {
			detail: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ["jobs", "detail", input],
					queryFn: () => detail(input),
				}),
			},
		},
	}),
}));

import { readPaneOpening } from "@/components/jobs/jobs-prefetch";

const ID = "11111111-1111-4111-8111-111111111111";

/** A finished plan with resources; `approval` decides whether a request waits. */
function job(approval: { status: string; expires_at: string } | null) {
	return {
		id: ID,
		job_type: "PLAN",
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

beforeEach(() => detail.mockReset());

describe("readPaneOpening", () => {
	it("a request that waits opens on Approval", async () => {
		detail.mockResolvedValue(job({ status: "pending", expires_at: "2099-01-01T00:00:00.000Z" }));
		expect(await readPaneOpening(client(), ID)).toEqual({ tabs: ["changes", "log", "approval", "details"], tab: "approval" });
	});

	it("a finished plan with nothing waiting opens on Changes", async () => {
		detail.mockResolvedValue(job(null));
		expect(await readPaneOpening(client(), ID)).toEqual({ tabs: ["changes", "log", "details"], tab: "changes" });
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
