// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job pane's test harness: a job as `jobs.detail` returns it, and the pane rendered over a cache
// already holding what the server prefetched, with its URL state (tab, dialog) kept in local state
// the way the workspace keeps it in the link. Each test file still declares its own `vi.mock`s —
// those are hoisted per file and cannot live here.

import { JobPane } from "@/components/jobs/workspace/job-pane";
import type { WorkspaceConfirm, WorkspaceTab } from "@/components/jobs/workspace/use-workspace-params";
import type { JobChanges } from "@/lib/jobs/changes";
import { orpc } from "@/lib/rpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { useState } from "react";
import { vi } from "vitest";

export const PANE_JOB_ID = "11111111-1111-4111-8111-111111111111";

/** A succeeded plan of `payments / staging` the reader may act on, with `fields` over it. */
export function paneJob(fields: Record<string, unknown> = {}) {
	return {
		id: PANE_JOB_ID,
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
		...fields,
	};
}

/** The pane with its tab and dialog in local state, as the workspace keeps them in the link. */
function Harness({
	tab,
	focus,
	onQueued,
	onRetryAuthors,
}: {
	tab: WorkspaceTab | null;
	focus: boolean;
	onQueued: (id: string) => void;
	onRetryAuthors?: () => void;
}) {
	const [current, setTab] = useState<WorkspaceTab | null>(tab);
	const [confirm, setConfirm] = useState<WorkspaceConfirm | null>(null);
	return (
		<JobPane
			jobId={PANE_JOB_ID}
			org="acme"
			focus={focus}
			tab={current}
			onTab={setTab}
			confirm={confirm}
			onConfirm={setConfirm}
			onToggleFocus={() => {}}
			onClose={() => {}}
			onQueued={onQueued}
			authorLabel={(id) => id}
			onRetryAuthors={onRetryAuthors}
		/>
	);
}

/** Renders the pane over `job` (a cache as the prefetch leaves it). */
export function renderJobPane(
	job: Record<string, unknown>,
	options: {
		tab?: WorkspaceTab;
		focus?: boolean;
		changes?: JobChanges;
		designSince?: { writes: number; last_at: string | null };
		/** Leaves `jobs.related` unseeded, so the pane reads it — and a test that fails reads sees it fail. */
		relatedUnread?: boolean;
		/** Stands for a failed members read: the workspace passes the pane this retry. */
		onRetryAuthors?: () => void;
	} = {},
) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(orpc.jobs.detail.queryKey({ input: { id: PANE_JOB_ID } }), job as never);
	client.setQueryData(orpc.jobs.logsHead.queryKey({ input: { id: PANE_JOB_ID } }), { lines: [], lastId: 0, final: true });
	client.setQueryData(orpc.jobs.changes.queryKey({ input: { id: PANE_JOB_ID } }), options.changes ?? null);
	if (!options.relatedUnread) {
		client.setQueryData(orpc.jobs.related.queryKey({ input: { id: PANE_JOB_ID } }), {
			typical_seconds: null,
			typical_runs: 0,
			rerun_of: null,
			rerun_as: null,
			chain: [],
			design_since: options.designSince ?? null,
		});
	}
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const onQueued = vi.fn();
	const view = render(
		<QueryClientProvider client={client}>
			<Harness tab={options.tab ?? null} focus={options.focus ?? false} onQueued={onQueued} onRetryAuthors={options.onRetryAuthors} />
		</QueryClientProvider>,
	);
	return { ...view, client, invalidate, onQueued };
}
