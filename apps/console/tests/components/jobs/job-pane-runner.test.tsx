// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #9322 — the job header named the runner only as `Runner bff421d5`. It now says whose runner ran
// the job (the org's own, or Alethia-hosted), its name when the reader may see it, and keeps the
// short id as the secondary detail. What the reader may see is `readJobDetail`'s decision
// (tests/lib/rpc/jobs-procedures.test.ts); this pins how the page words each answer.
//
// Since the fidelity pass (audit JOB-2) the runner is the Details tab's, not the header's: the
// approved mockup's header line is state, who and when.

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
import type { JobRunner } from "@/lib/rpc/procedures/jobs";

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
		can: { cancel: true, rerun: true, deploy: true, plan: true },
		held_by_incident: false,
	};
}

/** Renders the pane over a cache already holding what the server prefetched. */
function renderPage(row: ReturnType<typeof job>) {
	renderJobPane(paneJob(row), { tab: "details" });
}

describe("Job pane — the runner that ran the job", () => {
	it("keeps the runner out of the header line", () => {
		renderJobPane(paneJob(job({ operator: "self", name: "build-box-1" })));
		expect(document.querySelector('[data-slot="pane-meta"]')).not.toHaveTextContent("build-box-1");
		expect(document.querySelector('[data-slot="pane-meta"]')).not.toHaveTextContent("bff421d5");
	});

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
