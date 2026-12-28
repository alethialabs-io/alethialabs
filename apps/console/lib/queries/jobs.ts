// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs list's server half (lib/query/README.md → "Server-side filters" and "Paging"; #7483).
// Both jobs routes read through it: the org route with no project, a project's route with its
// project as the SCOPE.
//
// TWO PASSES, AND WHICH PREDICATES EACH ONE SEES IS THE POINT:
//
// | Pass | Scope (visibility, project) | Filters | Cursor |
// | --- | --- | --- | --- |
// | rows — newest first, `limit + 1` | yes | yes | yes |
// | facets — one `GROUP BY`, first page only | yes | **no** | no |
//
// The scope is the reader's visible jobs (`jobVisibleTo`, handed in by the procedure) and, on a
// project's list, that project. Because the facet pass sees the scope and nothing else, an option
// never disappears when it is picked, and a project's list never counts or offers another project's
// jobs. The same pass answers `universeEmpty`: no group at all means the scope holds no jobs, which
// is the first-run state — never a count (README → "Counts").
//
// There is no "matched" count and no total any more. The list used to read the newest `limit` rows
// and grow `limit` on every "Show more" up to a 500-row cap, so each click re-read the whole window
// and jobs past the cap were unreachable (#7483). Now each page is the rows strictly after the
// previous page's last row by `(created_at truncated to ms, id)` — the shared keyset codec
// (`lib/queries/keyset.ts`) — so the oldest job in a scope is as reachable as the newest.

import { and, asc, count, desc, eq, gte, ilike, inArray, lte, or, type SQL, sql } from "drizzle-orm";
import type { getServiceDb } from "@/lib/db";
import { likeTerm } from "@/lib/db/like";
import { cloudIdentities, jobs, projectEnvironments, projects, runners } from "@/lib/db/schema";
import { provisionJobStatus, provisionJobType } from "@/lib/db/schema/enums";
import {
	ATTENTION_CANDIDATE_CAP,
	ATTENTION_QUEUED_MS,
	ATTENTION_WINDOW_MS,
	type Attention,
	attentionGroup,
	type LatestApproval,
} from "@/lib/jobs/attention";
import { redactJobRow } from "@/lib/jobs/redact-snapshot";
import { type FacetOption, narrowTo, searchTerm } from "@/lib/queries/facets";
import {
	type KeysetListPage,
	type KeysetPageRequest,
	keysetAfter,
	keysetFetchLimit,
	keysetListPage,
	keysetOrderBy,
	keysetPage,
	keysetSortKey,
} from "@/lib/queries/keyset";

type Db = ReturnType<typeof getServiceDb>;
/** The scoped transaction handed to a `withScope` callback. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The list's SCOPE: predicates that bound the universe, applied to BOTH passes. Never a filter
 * (lib/query/README.md, "Scope is a predicate, never a filter").
 */
export interface JobsScope {
	/** The reader's job visibility (`jobVisibleTo`): job visibility follows project visibility. */
	visible: SQL | undefined;
	/** The project whose jobs list this is, on a project's route. */
	projectId?: string;
}

/**
 * The list's FILTERS: everything the bar can pick. Optional, and enum-shaped values are narrowed to
 * known members before SQL, so a stale link's unknown value drops out instead of failing the read.
 */
export interface JobsFilterQuery {
	/** ISO bounds on created_at (inclusive). An invalid bound is ignored, never a 500. */
	from?: string;
	to?: string;
	authors?: string[];
	envs?: string[];
	projects?: string[];
	statuses?: string[];
	types?: string[];
	/** Free-text contains-match over project name/slug, environment + runner names, and the error
	 * message (jobs carry no commit/branch column to search). */
	search?: string;
}

/** The jobs list's facet options, each counted over the SCOPE, whatever the filters. */
export interface JobsFacets {
	authors: FacetOption[];
	envs: FacetOption[];
	projects: FacetOption[];
	/** The job statuses, plus the derived {@link JOB_DRIFT_STATUS} when any drift check found drift. */
	statuses: FacetOption[];
	types: FacetOption[];
}

/**
 * The status filter value that is not a column value: a drift check that found drift
 * (`execution_metadata.drift_posture.drifted > 0`). It is a SUCCESS in `jobs.status` — the check
 * ran — and the list still lets a reader ask for exactly the checks that found something.
 */
export const JOB_DRIFT_STATUS = "drift";

/**
 * What the list pins above its day groups (Jobs final design §0), read on the FIRST page beside the
 * facets and refreshed with it (`KeysetListPage.pinned`). Unlike the facets it honours the filters — a reader who narrowed the
 * list to one project sees that project's attention rows only — but never the cursor: a failure
 * three pages down still needs attention on page one.
 */
export interface JobsPinned {
	/** The "Needs attention" group, ranked (`attentionGroup`), uncapped up to the candidate cap. */
	attention: Array<{ row: JobListRow; attention: Attention }>;
	/** Jobs queued or running now, newest first — the "Running now" group, minus any attention row. */
	running: JobListRow[];
}



/** Parse an ISO bound; undefined when absent/invalid (an invalid bound must not 500). */
function parseBound(iso?: string): Date | undefined {
	if (!iso) return undefined;
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? undefined : d;
}

/** A facet's running tally: each value's label and how many jobs in the scope carry it. */
type FacetTally = Map<string, { label: string | null; count: number }>;

/** Adds `n` jobs to `value`'s tally; a row the facet does not apply to (null) is skipped. */
function bump(tally: FacetTally, value: string | null, n: number, label: string | null = null): void {
	if (!value) return;
	const current = tally.get(value);
	if (current) current.count += n;
	else tally.set(value, { label, count: n });
}

/** A tally as facet options, sorted by label (falling back to the value). */
function asFacetOptions(tally: FacetTally): FacetOption[] {
	return [...tally.entries()]
		.map(([value, { label, count: n }]) => ({ value, label, count: n }))
		.sort((a, b) => (a.label ?? a.value).localeCompare(b.label ?? b.value));
}

/** The list's sort key: created_at truncated to ms — read by the ORDER BY and the cursor alike. */
const jobSortKey = keysetSortKey(jobs.created_at);

// THE CORRELATED READS. Written as raw SQL with the outer table spelled `"jobs"`, never as
// `${jobs.id}`: drizzle renders a column inside a select-list `sql` template UNQUALIFIED, so
// `aa.plan_job_id = ${jobs.id}` would compare the subquery's own column to itself and decorrelate.
// Every inner table carries an alias for the same reason. RLS applies to each inner read, so none
// of them can see a row the reader could not.

/**
 * The newest approval request on this plan (S3): its id, status and expiry, nothing else — the
 * requester's note is untrusted text and the list has no use for it. Answered by
 * `idx_apply_approvals_plan_job`; null for every job nobody asked to apply.
 */
const latestApproval = sql<LatestApproval | null>`(
	select json_build_object('id', aa.id, 'status', aa.status, 'expires_at', aa.expires_at)
	from apply_approvals aa
	where aa.plan_job_id = "jobs"."id"
	order by aa.created_at desc
	limit 1
)`;

/**
 * True when a drift check recorded drifted resources. Guarded, so a malformed value reads false, never a 500.
 * Exported for `GET /api/jobs?status=drift`, so the CLI's "drift found" and the page's are one predicate.
 */
export const driftFound = sql<boolean>`(case
	when jsonb_typeof("jobs"."execution_metadata" -> 'drift_posture' -> 'drifted') = 'number'
	then ("jobs"."execution_metadata" -> 'drift_posture' ->> 'drifted')::numeric > 0
	else false
end)`;

/**
 * True when something later answered this job (the attention rule's "not re-run yet" and "no later
 * check"): for a failure, a later plan or deploy of the same environment — a re-plan, whichever
 * surface started it; for a drift check, a later drift check or deploy of it. False for any other job.
 */
const followedUp = sql<boolean>`(case
	when "jobs"."status" = 'FAILED' then exists (
		select 1 from jobs later
		where later.environment_id = "jobs"."environment_id"
			and later.job_type in ('PLAN', 'DEPLOY')
			and later.created_at > "jobs"."created_at"
	)
	when "jobs"."job_type" = 'DETECT_DRIFT' then exists (
		select 1 from jobs later
		where later.environment_id = "jobs"."environment_id"
			and later.job_type in ('DETECT_DRIFT', 'DEPLOY')
			and later.created_at > "jobs"."created_at"
	)
	else false
end)`;

/** The scope predicate, built once and handed to both passes. */
function scopePredicate(scope: JobsScope): SQL | undefined {
	return and(scope.visible, scope.projectId ? eq(jobs.project_id, scope.projectId) : undefined);
}

/** The filter predicates — the rows pass only. */
function filterPredicates(query: JobsFilterQuery): (SQL | undefined)[] {
	const statuses = narrowTo(provisionJobStatus.enumValues, query.statuses);
	const drift = query.statuses?.includes(JOB_DRIFT_STATUS) === true;
	// "drift" widens the status filter like any other value: FAILED + drift is failures OR findings.
	const statusFilter =
		statuses && drift ? or(inArray(jobs.status, statuses), driftFound) : statuses ? inArray(jobs.status, statuses) : drift ? driftFound : undefined;
	const types = narrowTo(provisionJobType.enumValues, query.types);
	const from = parseBound(query.from);
	const to = parseBound(query.to);
	const search = searchTerm(query.search);
	const like = search ? likeTerm(search) : undefined;
	return [
		from ? gte(jobs.created_at, from) : undefined,
		to ? lte(jobs.created_at, to) : undefined,
		query.authors?.length ? inArray(jobs.user_id, query.authors) : undefined,
		query.envs?.length ? inArray(jobs.environment_id, query.envs) : undefined,
		query.projects?.length ? inArray(jobs.project_id, query.projects) : undefined,
		statusFilter,
		types ? inArray(jobs.job_type, types) : undefined,
		like
			? or(
					ilike(projects.project_name, like),
					ilike(projects.slug, like),
					ilike(projectEnvironments.name, like),
					ilike(runners.name, like),
					ilike(jobs.error_message, like),
				)
			: undefined,
	];
}

/**
 * The joined read every list row comes from: the job and the names the row shows, the plan's newest
 * approval request (S3) and whether a later job answered it. The rows pass and the pinned pass both
 * start here, so a pinned row and a listed row are the same shape.
 */
function listRead(tx: Tx) {
	return tx
		.select({
			job: jobs,
			project_name: projects.project_name,
			project_slug: projects.slug,
			runner_name: runners.name,
			runner_version: runners.version,
			cloud_provider: cloudIdentities.provider,
			cloud_identity_status: cloudIdentities.status,
			environment_name: projectEnvironments.name,
			environment_stage: projectEnvironments.stage,
			latest_approval: latestApproval,
			followed_up: followedUp,
		})
		.from(jobs)
		.leftJoin(projects, eq(jobs.project_id, projects.id))
		.leftJoin(runners, eq(jobs.runner_id, runners.id))
		.leftJoin(cloudIdentities, eq(jobs.cloud_identity_id, cloudIdentities.id))
		.leftJoin(projectEnvironments, eq(jobs.environment_id, projectEnvironments.id));
}

/** The rows pass: one page of filtered jobs strictly after the cursor, with the joined names. */
function rowsPass(tx: Tx, scope: JobsScope, query: JobsFilterQuery, page: KeysetPageRequest) {
	return (
		listRead(tx)
			.where(and(scopePredicate(scope), ...filterPredicates(query), keysetAfter(jobSortKey, jobs.id, page.cursor)))
			// `id` breaks ties, so two jobs created in the same millisecond keep one order and a page
			// boundary between them neither skips nor repeats a job.
			.orderBy(...keysetOrderBy(jobSortKey, jobs.id))
			.limit(keysetFetchLimit(page.limit))
	);
}

/**
 * The attention candidates: scope + filters + any job that MIGHT qualify, oldest first, capped. The
 * SQL only narrows — `attentionGroup` (lib/jobs/attention.ts) is the rule, so the boundaries
 * (24 h, 2 min, an approval's expiry, "followed up") are decided in one place and tested there.
 */
function attentionPass(tx: Tx, scope: JobsScope, query: JobsFilterQuery, now: Date) {
	// Two windows back on created_at: a job created 30 h ago that FINISHED 20 h ago is inside the rule's
	// window (it reads completed_at); the rule then drops whatever this slack let through.
	const candidateSince = new Date(now.getTime() - 2 * ATTENTION_WINDOW_MS);
	const queuedBefore = new Date(now.getTime() - ATTENTION_QUEUED_MS);
	// A raw template takes text, not a Date: postgres-js refuses a Date parameter outside a typed column.
	const waiting = sql`exists (
		select 1 from apply_approvals pending
		where pending.plan_job_id = "jobs"."id" and pending.status = 'pending' and pending.expires_at > ${now.toISOString()}::timestamptz
	)`;
	return listRead(tx)
		.where(
			and(
				scopePredicate(scope),
				...filterPredicates(query),
				or(
					and(eq(jobs.job_type, "PLAN"), eq(jobs.status, "SUCCESS"), waiting),
					and(eq(jobs.status, "FAILED"), gte(jobs.created_at, candidateSince)),
					and(eq(jobs.status, "QUEUED"), lte(jobs.created_at, queuedBefore)),
					and(eq(jobs.job_type, "DETECT_DRIFT"), eq(jobs.status, "SUCCESS"), gte(jobs.created_at, candidateSince), driftFound),
				),
			),
		)
		.orderBy(asc(jobs.created_at), asc(jobs.id))
		.limit(ATTENTION_CANDIDATE_CAP);
}

/** The jobs in flight now (queued, claimed, running), newest first, capped — the "Running now" group. */
function runningPass(tx: Tx, scope: JobsScope, query: JobsFilterQuery) {
	return listRead(tx)
		.where(and(scopePredicate(scope), ...filterPredicates(query), inArray(jobs.status, ["QUEUED", "CLAIMED", "PROCESSING"])))
		.orderBy(desc(jobs.created_at), desc(jobs.id))
		.limit(ATTENTION_CANDIDATE_CAP);
}

/** The facet pass: one grouped read over the SCOPE (no filter, no cursor) feeding every facet. */
function facetPass(tx: Tx, scope: JobsScope) {
	return tx
		.select({
			status: jobs.status,
			job_type: jobs.job_type,
			user_id: jobs.user_id,
			project_id: jobs.project_id,
			project_name: projects.project_name,
			environment_id: jobs.environment_id,
			environment_name: projectEnvironments.name,
			environment_stage: projectEnvironments.stage,
			drift: driftFound,
			jobs: count(),
		})
		.from(jobs)
		.leftJoin(projects, eq(jobs.project_id, projects.id))
		.leftJoin(projectEnvironments, eq(jobs.environment_id, projectEnvironments.id))
		.where(scopePredicate(scope))
		.groupBy(
			jobs.status,
			jobs.job_type,
			jobs.user_id,
			jobs.project_id,
			projects.project_name,
			jobs.environment_id,
			projectEnvironments.name,
			projectEnvironments.stage,
			driftFound,
		);
}

/** The facet pass's groups summed into every facet, and whether the scope holds any job at all. */
function tallyFacets(groups: Awaited<ReturnType<typeof facetPass>>): { facets: JobsFacets; universeEmpty: boolean } {
	const authorF: FacetTally = new Map();
	const envF: FacetTally = new Map();
	const projectF: FacetTally = new Map();
	const statusF: FacetTally = new Map();
	const typeF: FacetTally = new Map();
	let any = false;
	for (const g of groups) {
		const n = Number(g.jobs);
		if (n > 0) any = true;
		bump(authorF, g.user_id, n);
		bump(
			envF,
			g.environment_id,
			n,
			g.environment_name
				? g.environment_stage
					? `${g.environment_name} (${g.environment_stage})`
					: g.environment_name
				: null,
		);
		bump(projectF, g.project_id, n, g.project_name);
		bump(statusF, g.status, n);
		if (g.drift) bump(statusF, JOB_DRIFT_STATUS, n);
		bump(typeF, g.job_type, n);
	}
	return {
		facets: {
			authors: asFacetOptions(authorF),
			envs: asFacetOptions(envF),
			projects: asFacetOptions(projectF),
			statuses: asFacetOptions(statusF),
			types: asFacetOptions(typeF),
		},
		universeEmpty: !any,
	};
}

/** One fetched row flattened for the list, the job-snapshot filter kept on every user-facing row. */
function toListRow(r: Awaited<ReturnType<typeof rowsPass>>[number]) {
	const approval = r.latest_approval;
	return {
		...redactJobRow(r.job),
		project_name: r.project_name ?? null,
		project_slug: r.project_slug ?? null,
		runner_name: r.runner_name ?? null,
		runner_version: r.runner_version ?? null,
		cloud_provider: r.cloud_provider ?? null,
		cloud_identity_status: r.cloud_identity_status ?? null,
		environment_name: r.environment_name ?? null,
		environment_stage: r.environment_stage ?? null,
		latest_approval: approval
			? { id: approval.id, status: approval.status, expires_at: new Date(approval.expires_at).toISOString() }
			: null,
		followed_up: r.followed_up === true,
	};
}

/** A row of the jobs list as the browser receives it. */
export type JobListRow = ReturnType<typeof toListRow>;

/**
 * The pinned groups for the first page: the attention candidates run through the rule, and the jobs
 * in flight minus any job already pinned for attention (a job appears once).
 */
async function pinnedPass(tx: Tx, scope: JobsScope, query: JobsFilterQuery, now: Date): Promise<JobsPinned> {
	const [attention, inFlight] = await Promise.all([queryJobsAttention(tx, scope, query, now), runningPass(tx, scope, query)]);
	const pinnedIds = new Set(attention.map((a) => a.row.id));
	const running = inFlight.map(toListRow).filter((row) => !pinnedIds.has(row.id));
	return { attention, running };
}

/**
 * The "Needs attention" group on its own, ranked by the one rule (`attentionGroup`): the page's pinned
 * group, and what `GET /api/jobs?attention=true` (`alethia jobs list --attention`) and the remote MCP's
 * `list_resources` (kind job, filter.needs_attention) answer. Bounded by `ATTENTION_CANDIDATE_CAP`.
 */
export async function queryJobsAttention(
	tx: Tx,
	scope: JobsScope,
	query: JobsFilterQuery,
	now: Date = new Date(),
): Promise<JobsPinned["attention"]> {
	const candidates = await attentionPass(tx, scope, query, now);
	return attentionGroup(candidates.map(toListRow), now.getTime()).map(({ job, attention: a }) => ({ row: job, attention: a }));
}

/**
 * One page of the jobs list (lib/query/README.md → "Paging"): at most `page.limit` jobs strictly
 * after `page.cursor`, newest first (ties by id), with `nextCursor` exact (one extra row read), and —
 * on the FIRST page only — the facet pass over the unfiltered scope, `universeEmpty`, and the
 * pinned groups ({@link JobsPinned}).
 *
 * Nothing here is unbounded: the rows pass reads `limit + 1` rows, the facet pass returns one row
 * per distinct (status, type, author, project, environment, drift), and each pinned pass reads at
 * most `ATTENTION_CANDIDATE_CAP` rows.
 */
export async function queryJobsPage(
	tx: Tx,
	scope: JobsScope,
	query: JobsFilterQuery,
	page: KeysetPageRequest,
	now: Date = new Date(),
): Promise<KeysetListPage<JobListRow, JobsFacets, JobsPinned>> {
	const firstPage = page.cursor === undefined;
	// Every pass is handed to ONE `Promise.all`, rows first: they run concurrently on the
	// transaction, and a later page issues the rows pass alone. The pinned passes start one microtask
	// later, so the rows and facet reads are always issued first and in that order.
	const [fetched, groups, pinned] = await Promise.all([
		rowsPass(tx, scope, query, page),
		firstPage ? facetPass(tx, scope) : null,
		firstPage ? Promise.resolve().then(() => pinnedPass(tx, scope, query, now)) : null,
	]);
	const cut = keysetPage(fetched, page.limit, (r) => ({ at: r.job.created_at, id: r.job.id }));
	return keysetListPage(
		{ rows: cut.rows.map(toListRow), nextCursor: cut.nextCursor },
		groups === null ? null : tallyFacets(groups),
		pinned,
	);
}
