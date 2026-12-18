// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #9322 — the job header named the runner only as `Runner bff421d5`. It now says whose runner ran
// the job (the org's own, or Alethia-hosted), its name when the reader may see it, and keeps the
// short id as the secondary detail. What the reader may see is `readJobDetail`'s decision
// (tests/lib/rpc/jobs-procedures.test.ts); this pins how the page words each answer.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/jobs", () => ({ applyPlan: vi.fn(), cancelJob: vi.fn(), rerunJob: vi.fn() }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme", id: JOB_ID }),
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: [], state: null, reconnect: () => {}, complete: true }),
}));
vi.mock("@/components/runners/runner-select-popover", () => ({ RunnerSelectPopover: () => null }));

import { JobDetail } from "@/app/(private)/[org]/~/jobs/[id]/job-detail";
import type { JobRunner } from "@/lib/rpc/procedures/jobs";
import { orpc } from "@/lib/rpc/client";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const RUNNER_ID = "bff421d5-0000-4000-8000-000000000000";

/** A finished DEPLOY that `RUNNER_ID` ran; each case sets what the reader may know about it. */
function job(runner: JobRunner | null) {
	return {
		id: JOB_ID,
		job_type: "DEPLOY",
		status: "SUCCESS",
		project_id: "proj-1",
		environment_id: "env-1",
		project_name: "payments",
		project_slug: "payments",
		environment_name: "staging",
		runner_id: RUNNER_ID,
		runner,
		created_at: "2026-12-11T22:00:00.000Z",
		started_at: "2026-12-11T22:01:00.000Z",
		completed_at: "2026-12-11T22:05:00.000Z",
		error_message: null,
		config_snapshot: null,
		execution_metadata: null,
		approval: null,
		can: { cancel: true, rerun: true, deploy: true },
	};
}

/** Renders the page over a cache already holding what the server prefetched. */
function renderPage(row: ReturnType<typeof job>) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(orpc.jobs.detail.queryKey({ input: { id: JOB_ID } }), row as never);
	client.setQueryData(orpc.jobs.logsHead.queryKey({ input: { id: JOB_ID } }), { lines: [], lastId: 0, final: true });
	render(
		<QueryClientProvider client={client}>
			<JobDetail jobId={JOB_ID} column="mx-auto max-w-4xl" />
		</QueryClientProvider>,
	);
}

describe("Job detail — the runner that ran the job", () => {
	it("names the org's own runner, says it is theirs, and keeps the short id", () => {
		renderPage(job({ operator: "self", name: "build-box-1" }));
		expect(screen.getByText(/Your runner/)).toBeInTheDocument();
		expect(screen.getByText("build-box-1")).toBeInTheDocument();
		expect(screen.getByText("bff421d5")).toBeInTheDocument();
		expect(screen.queryByText(/Alethia-hosted/)).not.toBeInTheDocument();
	});

	it("says an Alethia-operated runner ran it, with its name where the reader may see it", () => {
		renderPage(job({ operator: "managed", name: "fleet-fsn1-01" }));
		expect(screen.getByText(/Alethia-hosted/)).toBeInTheDocument();
		expect(screen.getByText("fleet-fsn1-01")).toBeInTheDocument();
		expect(screen.queryByText(/Your runner/)).not.toBeInTheDocument();
	});

	it("an Alethia-hosted runner whose name is withheld reads as Alethia-hosted and the id alone", () => {
		renderPage(job({ operator: "managed", name: null }));
		expect(screen.getByText(/Alethia-hosted/)).toBeInTheDocument();
		expect(screen.getByText("bff421d5")).toBeInTheDocument();
	});

	it("a runner the reader may not name claims no operator — only the id", () => {
		renderPage(job(null));
		expect(screen.getByText("bff421d5")).toBeInTheDocument();
		expect(screen.queryByText(/Your runner|Alethia-hosted/)).not.toBeInTheDocument();
	});
});
