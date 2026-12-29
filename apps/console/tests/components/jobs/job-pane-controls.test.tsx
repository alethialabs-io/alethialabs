// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6818, carried into the job pane (Jobs final design §4) — the pane around its log:
//
//   · a control the reader may not use is DISABLED WITH ITS REASON, never hidden and never left to
//     be pressed and refused (components/errors/manage-gate.ts);
//   · a read that was refused renders the shared refusal, a read that failed renders an error with
//     a retry, and neither looks like the other (RUBRIC B4);
//   · the log hook is told when the job has finished, which is what lets it open no stream;
//   · a plan with a request to deploy from it shows the request, and a deploy shows its warnings;
//   · the header holds AT MOST ONE primary action, chosen by the job's state (pane-model.ts).

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the page handed the log hook, most recent call last. */
const logHook = vi.hoisted(() => ({ calls: [] as Array<{ jobId: string | null; finished: boolean | undefined }> }));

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
// The Approval tab reads the viewer, which follows the live session. Left real, better-auth's session
// atom mounts here and unmounts on nanostores' delayed timer, which can fire after the file's jsdom
// window is gone: `target.removeEventListener is not a function`, an unhandled error that fails the
// shard although every test passed. A session that never answers is all these controls need. `get`
// returns ONE object: `useSyncExternalStore` re-renders whenever the snapshot is a new object.
const PENDING_SESSION = vi.hoisted(() => ({ data: null, isPending: true, error: null, settled: false }));
vi.mock("@/lib/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/client")>()),
	liveSession: {
		subscribe: () => () => {},
		get: () => PENDING_SESSION,
		onPossibleChange: () => () => {},
	},
}));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: (jobId: string | null, _head: unknown, _settled: unknown, options?: { finished?: boolean }) => {
		logHook.calls.push({ jobId, finished: options?.finished });
		return { logs: [], state: null, reconnect: () => {}, complete: true };
	},
}));

import { JobPane } from "@/components/jobs/workspace/job-pane";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import type { WorkspaceTab } from "@/components/jobs/workspace/use-workspace-params";
import { orpc } from "@/lib/rpc/client";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const ALL = { cancel: true, rerun: true, deploy: true, plan: true };

/** A job of an environment; each case sets its kind, its status and what the reader may do. */
function job(fields: Record<string, unknown> = {}) {
	return {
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
		can: ALL,
		...fields,
	};
}

/** A cache with an empty log head, in which a read that already failed is not tried again on mount. */
function newClient(): QueryClient {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } },
	});
	client.setQueryData(orpc.jobs.logsHead.queryKey({ input: { id: JOB_ID } }), { lines: [], lastId: 0, final: true });
	client.setQueryData(orpc.jobs.changes.queryKey({ input: { id: JOB_ID } }), null);
	return client;
}

/** The pane beside the list, with no dialog in the link and `tab` (none: the job's default). */
function pane(tab: WorkspaceTab | null = null): ReactNode {
	return (
		<JobPane
			jobId={JOB_ID}
			org="acme"
			focus={false}
			tab={tab}
			onTab={() => {}}
			confirm={null}
			onConfirm={() => {}}
			onToggleFocus={() => {}}
			onClose={() => {}}
			onQueued={() => {}}
			authorLabel={(id) => id}
		/>
	);
}

/** Renders the pane over a cache already holding the job, as the server's prefetch leaves it. */
function renderPage({ data, tab = null }: { data: ReturnType<typeof job>; tab?: WorkspaceTab | null }) {
	const client = newClient();
	client.setQueryData(orpc.jobs.detail.queryKey({ input: { id: JOB_ID } }), data as never);
	return render(<QueryClientProvider client={client}>{pane(tab)}</QueryClientProvider>);
}

/** Renders the page over a cache in which the job's read has already ended in `error`. */
async function renderFailed(error: Error) {
	const client = newClient();
	await client.prefetchQuery({
		queryKey: orpc.jobs.detail.queryKey({ input: { id: JOB_ID } }),
		queryFn: () => Promise.reject(error),
	});
	return render(<QueryClientProvider client={client}>{pane()}</QueryClientProvider>);
}

beforeEach(() => {
	logHook.calls = [];
});

describe("a control the reader may not use is disabled with its reason", () => {
	it("Cancel on a running job", () => {
		renderPage({ data: job({ job_type: "DEPLOY", status: "PROCESSING", can: { ...ALL, cancel: false } }) });
		const cancel = screen.getByRole("button", { name: "Cancel" });
		expect(cancel).toBeDisabled();
		expect(cancel).toHaveAccessibleDescription(MANAGE_DENIED_REASON);
	});

	it("Deploy on a succeeded plan", () => {
		renderPage({ data: job({ can: { ...ALL, deploy: false } }) });
		const deploy = screen.getByRole("button", { name: "Deploy…" });
		expect(deploy).toBeDisabled();
		expect(deploy).toHaveAccessibleDescription(MANAGE_DENIED_REASON);
	});

	it("Re-plan on a failed plan", () => {
		renderPage({ data: job({ status: "FAILED", can: { ...ALL, rerun: false } }) });
		const rerun = screen.getByRole("button", { name: "Re-plan" });
		expect(rerun).toBeDisabled();
		expect(rerun).toHaveAccessibleDescription(MANAGE_DENIED_REASON);
	});

	it("a reader who may use them gets live controls with nothing to explain", () => {
		for (const [data, name] of [
			[job(), "Deploy…"],
			[job({ status: "FAILED" }), "Re-plan"],
			[job({ job_type: "DEPLOY", status: "PROCESSING" }), "Cancel"],
		] as const) {
			const { unmount } = renderPage({ data });
			// A failed job's verdict repeats Re-plan beside Go to line N (the approved mockup's `.verdict2`);
			// the header's is the first in the document.
			const [control] = screen.getAllByRole("button", { name });
			if (!control) throw new Error(`no ${name} button`);
			expect(control).toBeEnabled();
			expect(control).not.toHaveAccessibleDescription();
			unmount();
		}
	});

	it("the header holds one primary action: a succeeded plan offers Deploy, not Re-plan or Cancel", () => {
		renderPage({ data: job() });
		expect(screen.getByRole("button", { name: "Deploy…" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Re-plan" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
	});

	it("a waiting request hands off to Approvals: Review request is a link, never approve or reject here", () => {
		renderPage({
			data: job({
				approval: {
					id: "33333333-3333-4333-8333-333333333333",
					plan_job_id: "11111111-1111-4111-8111-111111111111",
					plan_sha256: "4e2d9b10".padEnd(64, "0"),
					operation: "deploy",
					status: "pending",
					requested_at: "2026-11-20T10:00:00.000Z",
					expires_at: "2999-01-01T00:00:00.000Z",
					decided_at: null,
					consumed_job_id: null,
				},
			}),
		});
		expect(screen.getByRole("link", { name: "Review request" })).toHaveAttribute(
			"href",
			"/acme/~/approvals?selected=33333333-3333-4333-8333-333333333333",
		);
		expect(screen.queryByRole("button", { name: /approve|reject/i })).toBeNull();
	});

	it("a destroy offers no primary action", () => {
		renderPage({ data: job({ job_type: "DESTROY", status: "FAILED" }) });
		for (const name of ["Deploy…", "Re-plan", "Cancel"]) expect(screen.queryByRole("button", { name })).toBeNull();
	});
});

describe("a job that could not be read", () => {
	it("a refusal renders the shared refusal: no retry, not an error", async () => {
		const { container } = await renderFailed(new ORPCError("FORBIDDEN", { defined: true }));
		expect(screen.getByText("You don't have access to this job")).toBeInTheDocument();
		expect(container.querySelector('[data-state="refused"][data-refusal="forbidden"]')).not.toBeNull();
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("a failure renders an error with a retry: not a refusal, not 'not found'", async () => {
		const { container } = await renderFailed(new Error("network"));
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load this job");
		expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
		expect(container.querySelector('[data-state="refused"]')).toBeNull();
		expect(screen.queryByText("Job not found.")).toBeNull();
	});
});

describe("the log hook is told whether the job has finished", () => {
	it.each([
		["QUEUED", false],
		["CLAIMED", false],
		["PROCESSING", false],
		["SUCCESS", true],
		["FAILED", true],
		["CANCELLED", true],
	] as const)("%s → finished: %s", (status, finished) => {
		renderPage({ data: job({ job_type: "DEPLOY", status }) });
		expect(logHook.calls.at(-1)).toEqual({ jobId: JOB_ID, finished });
	});
});

describe("what a job's page says beyond its status", () => {
	it("a plan somebody asked to deploy from shows the request as a wait on a person", async () => {
		renderPage({
			data: job({
				approval: {
					id: "33333333-3333-4333-8333-333333333333",
					plan_job_id: "11111111-1111-4111-8111-111111111111",
					plan_sha256: "4e2d9b10".padEnd(64, "0"),
					operation: "deploy",
					status: "pending",
					requested_at: "2026-11-20T10:00:00.000Z",
					expires_at: "2999-01-01T00:00:00.000Z",
					decided_at: null,
					consumed_job_id: null,
				},
			}),
		});
		// The tab asks for the full review first; with no review to read it falls back to the notice.
		await waitFor(() => expect(document.querySelector('[data-slot="job-approval"]')).not.toBeNull());
		const notice = document.querySelector('[data-slot="job-approval"]');
		expect(notice).toHaveTextContent("Waiting for approval");
		expect(notice).toHaveTextContent("waiting for a person to approve it");
	});

	it("a plan nobody asked to deploy from shows no request", () => {
		renderPage({ data: job() });
		expect(document.querySelector('[data-slot="job-approval"]')).toBeNull();
	});

	it("a deploy that succeeded with warnings shows them", () => {
		// Over the log, where the deploy's verdict is (Jobs final design §3.2).
		renderPage({
			tab: "log",
			data: job({
				job_type: "DEPLOY",
				execution_metadata: {
					gitops_status: { mode: "gitops", manifest_warnings: ["service api skipped: no image", "binding db: endpoint unresolved"] },
				},
			}),
		});
		const warnings = screen.getByRole("region", { name: "Deploy warnings" });
		expect(warnings).toHaveTextContent("2 deploy warnings");
		expect(warnings).toHaveTextContent("service api skipped: no image");
		expect(warnings).toHaveTextContent("binding db: endpoint unresolved");
	});

	it("a FAILED deploy shows its warnings too: they are often the cause", () => {
		renderPage({
			data: job({
				job_type: "DEPLOY",
				status: "FAILED",
				error_message: "apply failed",
				execution_metadata: { gitops_status: { manifest_warnings: ["credential facet unsatisfied: registry"] } },
			}),
		});
		expect(screen.getByRole("region", { name: "Deploy warnings" })).toHaveTextContent(
			"credential facet unsatisfied: registry",
		);
	});

	it("a deploy with no warnings shows no warnings block", () => {
		renderPage({ data: job({ job_type: "DEPLOY", execution_metadata: { gitops_status: { mode: "gitops" } } }) });
		expect(screen.queryByRole("region", { name: "Deploy warnings" })).toBeNull();
	});
});
