// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6732 — the job header's duration. A Plan cancelled after 120 days in the queue read "2880h 19m",
// for two reasons: `formatDuration` had no unit above hours, and the page showed the job's whole
// wait as its "duration" although the job never started. A job with no `started_at` has no run
// time, so the header says it never started and how long it waited.

import { screen } from "@testing-library/react";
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
}));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: [], state: null, reconnect: () => {}, complete: true }),
}));

import { paneJob, renderJobPane } from "./pane-harness";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const CREATED = "2026-07-19T10:00:00.000Z";
/** 120 days and 19 minutes after CREATED: the production row the issue was filed from. */
const COMPLETED = "2026-11-16T10:19:00.000Z";

/** A terminal PLAN; each case sets which timestamps it has. */
function job(fields: { status: string; started_at: string | null }) {
	return {
		id: JOB_ID,
		job_type: "PLAN",
		project_id: "proj-1",
		environment_id: "env-1",
		project_name: "payments",
		project_slug: "payments",
		environment_name: "staging",
		runner_id: null,
		created_at: CREATED,
		completed_at: COMPLETED,
		error_message: null,
		config_snapshot: null,
		execution_metadata: null,
		approval: null,
		can: { cancel: true, rerun: true, deploy: true, plan: true },
		...fields,
	};
}

/** Renders the pane over a cache already holding what the server prefetched. */
function renderPage(row: ReturnType<typeof job>) {
	renderJobPane(paneJob(row));
}

describe("Job pane — duration", () => {
	it("says a job that never started waited, in days, rather than calling the wait its duration", () => {
		renderPage(job({ status: "CANCELLED", started_at: null }));
		expect(screen.getByText("Never started · waited 120d 0h")).toBeInTheDocument();
		expect(screen.queryByText(/2880h/)).not.toBeInTheDocument();
	});

	it("shows a job that did start by its span alone", () => {
		renderPage(job({ status: "SUCCESS", started_at: "2026-07-19T10:01:00.000Z" }));
		expect(screen.getByText("120d 0h")).toBeInTheDocument();
		expect(screen.queryByText(/Never started/)).not.toBeInTheDocument();
	});
});
