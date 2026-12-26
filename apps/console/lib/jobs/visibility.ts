// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// JOB VISIBILITY FOLLOWS PROJECT VISIBILITY. A job is visible to a reader exactly when its project
// is: a reader who may view project P sees P's jobs, and a reader who may not (no grant, or an
// explicit deny on P) sees none of them. A job with no project (an org-level job, or one whose
// project was deleted) is org-wide and follows the org's own job permission.
//
// The project set is the PDP's own answer (`listAccessible(actor, "view", "project")`), so both
// engines (community Postgres RBAC, enterprise OpenFGA) decide it, deny-aware, in one place.
//
// THE CREDENTIAL'S LIMIT APPLIES TOO. An actor built from a limited credential (a service token, an
// MCP OAuth token — `Actor.ceiling`) sees only what that limit admits, by the same rules the PDP
// wrapper applies to every other decision (`filterToCeiling`, lib/authz/scope-ceiling.ts): a project
// list narrows the set to its projects, and — as `ceilingDecision` refuses a job naming no project to
// such a credential — it also hides the org-wide jobs. An actor with no ceiling is answered exactly as
// before. The rule itself lives in one place, `filterToCeiling`: this module applies it to a
// memoized engine answer, and `cliViewableProjectIds` (lib/cli/project-access.ts) gets it from the
// PDP wrapper's `listAccessible` — the same function either way, so the two sets cannot disagree.
// tests/lib/authz/list-accessible-carries-actor.test.ts refuses a `listAccessible` call that hands
// the PDP a hand-built `{ userId, orgId }` outside this file.
//
// WHICH READERS APPLY IT — named, because "every" is a claim the next reader relies on:
//   · the console's jobs read procedures (lib/rpc/procedures/jobs.ts): the list page's rows, facet
//     counts and total; one job; its status; its plan result; its log head; one project's jobs;
//   · the shell's job feeds (lib/rpc/procedures/workspace.ts): the capped `workspace.recentJobs`
//     (the bell, toasts, breadcrumbs, the command palette, the overview's recent jobs) and the full
//     `workspace.jobs` (`getJobs`, also the assistant's `list_jobs` and mentions); the assistant's
//     `get_job` and `get_plan_result` read through the procedures' readers;
//   · the create flow's repository-scan reads (lib/rpc/procedures/projects.ts `readScanStatus`, #6131,
//     and the stored proposal's job read, lib/proposals/server.ts → repository.ts `loadScanJobs`,
//     #6872, behind `readScanProposal` and `getMergedScanProposal`) — an ANALYZE_REPO job carries no
//     project, so it is org-wide here;
//   · the console's re-run, cancel, apply and verification override (app/server/actions/jobs.ts);
//   · the per-job log stream (app/api/stream/jobs/[id]);
//   · the runners page's job overlay — the job in flight on each runner card
//     (`readActiveRunnerJobs`, lib/rpc/procedures/runners.ts, #6123);
//   · the CLI: `GET /api/jobs`, `GET /api/cli/jobs/[id]`, `GET /api/cli/jobs/[id]/logs` and
//     `POST /api/cli/jobs/[id]/cancel`.
//   · the Evidence page's read (lib/rpc/procedures/evidence.ts, #6126) uses the same project set
//     (`viewableProjectIds`) for its verdicts and waivers; its org-level arm is narrower — a waiver
//     shows org-wide only when its job has neither a project nor an environment.
// The cancel both surfaces share (lib/jobs/cancel.ts) reads through the same predicate.
// Reads that are NOT on this list do not apply it. Adding a jobs read means adding it here.
//
// The rule reads `jobs.project_id`. Every job of a project carries it — a project's scans too, since
// #6121. A scan enqueued before that carried its project only in its snapshot
// (`config_snapshot.project_id`): programmables.sql backfills the column for those, and until every
// deployment has run that backfill the predicate below ALSO reads the snapshot for a scan whose
// column is empty, so a scan is never org-wide — the same project `projectOf` (lib/jobs/operation.ts)
// resolves for its cancel.

import "server-only";

import { and, inArray, isNull, notInArray, or, type SQL, sql } from "drizzle-orm";
import { cache } from "react";
import { getPdp } from "@/lib/authz";
import { filterToCeiling } from "@/lib/authz/scope-ceiling";
import type { ResolvedScope } from "@/lib/authz/types";
import { jobs } from "@/lib/db/schema";
import { isScan, type JobTarget, projectOf, SCAN_KINDS } from "@/lib/jobs/operation";

/**
 * The engine's answer for one PERSON in one org (user, org — no credential limit), memoized for the
 * duration of ONE server render: a page that reads a job, its log head and its list asks once, not
 * three times. `cache()` is per request — it is a pass-through outside a React server render (route
 * handlers, actions), where each call asks — so no answer outlives the request that asked it, and a
 * changed grant is read on the next one.
 *
 * Never read directly: {@link viewableProjectIds} narrows it to the actor's own credential limit.
 * The memo is keyed on the person only because the limit is applied after it, per call.
 */
const personViewableFor = cache(
	(userId: string, orgId: string): Promise<string[]> => getPdp().listAccessible({ userId, orgId }, "view", "project"),
);

/**
 * The ids of the projects `actor` may view — the set job visibility follows, and the one every
 * project-owned list filters on. The person's grants (deny-aware, either engine), narrowed to the
 * credential the actor was built from (`actor.ceiling`, by `filterToCeiling`, the same rule the PDP
 * wrapper applies to `listAccessible`). The whole actor goes to the filter, so a limit it learns
 * later reaches this set without a change here.
 */
export async function viewableProjectIds(actor: ResolvedScope): Promise<string[]> {
	return filterToCeiling(actor, "view", "project", await personViewableFor(actor.userId, actor.orgId));
}

/**
 * Whether `actor` may see org-wide jobs (a job naming no project) at all. False for a credential
 * limited to a project list: `ceilingDecision` refuses such a credential every job that names no
 * project, so the list form must hide them too. True for everyone else, ceiling or not.
 */
export function seesOrgWideJobs(actor: ResolvedScope): boolean {
	return !actor.ceiling || actor.ceiling.projectIds === null;
}

/**
 * The predicate on `jobs` for a reader who may view exactly `projectIds`:
 *   · the job's project is one of them; or
 *   · it has no project and is not a scan (an org-level job, or one whose project was deleted) —
 *     only when `orgWide` is true (the default; {@link jobVisibleTo} passes {@link seesOrgWideJobs});
 *   · it is a scan with no project in the column whose SNAPSHOT names one of them (a scan enqueued
 *     before scans carried the column — see the header). A scan naming no project anywhere is hidden.
 */
export function jobVisibleWhere(projectIds: readonly string[], orgWide = true): SQL {
	const scans = [...SCAN_KINDS];
	const orgWideArm = orgWide ? (and(isNull(jobs.project_id), notInArray(jobs.job_type, scans)) ?? sql`false`) : sql`false`;
	if (projectIds.length === 0) return orgWideArm;
	const ids = [...projectIds];
	const legacyScan = and(
		isNull(jobs.project_id),
		inArray(jobs.job_type, scans),
		inArray(sql`${jobs.config_snapshot}->>'project_id'`, ids),
	);
	return or(orgWideArm, inArray(jobs.project_id, ids), legacyScan) ?? orgWideArm;
}

/** The predicate on `jobs` for `actor`: {@link jobVisibleWhere} over the projects they may view. */
export async function jobVisibleTo(actor: ResolvedScope): Promise<SQL> {
	return jobVisibleWhere(await viewableProjectIds(actor), seesOrgWideJobs(actor));
}

/**
 * Whether `job` is visible to `actor` — for a read that already holds the row. The same rule as
 * {@link jobVisibleTo}: the job's project (its column, or for a scan its snapshot — `projectOf`)
 * must be one the actor may view; a job with no project is org-wide (to an actor that
 * {@link seesOrgWideJobs}), except a scan naming none.
 */
export async function isJobVisible(actor: ResolvedScope, job: JobTarget): Promise<boolean> {
	const projectId = projectOf(job);
	if (projectId === null) return !isScan(job.job_type) && seesOrgWideJobs(actor);
	return (await viewableProjectIds(actor)).includes(projectId);
}
