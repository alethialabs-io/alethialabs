// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { JobWithMeta } from "@/app/server/actions/jobs";
import type { JobListRow } from "@/lib/queries/jobs";

/**
 * Builds a complete `JobWithMeta` row for tests — a DEPLOY job scoped to "web · production"
 * by default. Override any field per case. Typed as `JobWithMeta` (no casts) so a schema
 * change that drops/renames a column fails the build here too.
 */
export function makeJob(overrides: Partial<JobWithMeta> = {}): JobWithMeta {
	return {
		id: "job-1",
		user_id: "user-1",
		org_id: null,
		project_id: "proj-1",
		environment_id: "env-1",
		cloud_identity_id: null,
		job_type: "DEPLOY",
		initiated_by: "user",
		config_snapshot: {},
		configuration_hash: null,
		config_snapshot_sig: null,
		status: "QUEUED",
		priority: 0,
		provider: null,
		requires_self_runner: false,
		required_capabilities: [],
		runner_id: null,
		assigned_runner_id: null,
		plan_job_id: null,
		approval_id: null,
		plan_sha256: null,
		destroy_plan: false,
		claimed_at: null,
		started_at: null,
		completed_at: null,
		attempts: 0,
		max_attempts: 5,
		progress_at: null,
		usage_reported_at: null,
		error_message: null,
		execution_metadata: null,
		verify_override: null,
		traceparent: null,
		idempotency_key: null,
		requested_via: null,
		created_at: new Date("2026-06-30T00:00:00.000Z"),
		updated_at: new Date("2026-06-30T00:00:00.000Z"),
		project_name: "web",
		project_slug: "web",
		runner_name: null,
		runner_version: null,
		cloud_provider: null,
		cloud_identity_status: null,
		environment_name: "production",
		environment_stage: null,
		...overrides,
	};
}

/** A jobs-list row (`JobListRow`, lib/queries/jobs.ts): a job with the list read's joins, no approval, not followed up. */
export function makeJobListRow(overrides: Partial<JobListRow> = {}): JobListRow {
	return { ...makeJob(), latest_approval: null, followed_up: false, ...overrides };
}
