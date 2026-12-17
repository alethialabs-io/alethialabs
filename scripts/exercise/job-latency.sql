-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
-- SPDX-License-Identifier: AGPL-3.0-only
--
-- PX-L8 (#9386): job latency from `jobs` timestamps — spec §4.7 rows queue-claim-warm,
-- queue-claim-cold, job-plan, job-deploy-<cloud> and job-destroy-<cloud>.
--
--   psql "$URL" -X -q -A -t -v ON_ERROR_STOP=1 [-v window_days=28] -f scripts/exercise/job-latency.sql
--
-- READ ONLY, BY CONSTRUCTION. Everything runs inside BEGIN TRANSACTION READ ONLY and ends in
-- ROLLBACK, so Postgres itself refuses any write this file could be edited to contain; there is no
-- DDL, no function call with side effects, no temp table. statement_timeout bounds it at 60 s so a
-- slow plan cannot hold a production connection. apps/console/scripts/exercise/perf-jobs.ts also
-- connects with default_transaction_read_only=on, a second, independent refusal.
--
-- IT PRINTS ONE LINE: a JSON object, nothing else (`-q -A -t`). Durations are in SECONDS and
-- percentiles are NEAREST-RANK (percentile_disc), the definition perf-measure.ts uses. A metric with
-- no jobs is `null` with n = 0, never 0.
--
-- WHAT EACH NUMBER MEANS.
--   claim      created_at → claimed_at, for jobs created in the window that were claimed. A job
--              requeued by recovery (attempts > 0) is left out: its claimed_at is the LAST claim, so
--              created → claimed would include the dead runner's whole run.
--   cold       the claiming runner is `managed` and its usage session (runner_usage_sessions) opened
--              AFTER the job was created and no later than the claim: the runner came up for this
--              job, so the wait includes a VM boot. Everything else claimed is `warm`: a self-operated
--              runner, or a managed one that was already online.
--   plan       PLAN jobs that ended SUCCESS: coalesce(started_at, claimed_at) → completed_at.
--   deploy /   DEPLOY and DESTROY jobs that ended SUCCESS, per cloud (cloud_identities.provider
--   destroy    of the job's identity): coalesce(started_at, claimed_at) → completed_at. Reported as
--              n, p50, p95 and max; perf-jobs.ts decides which one a row holds.
--
-- WHICH DATABASE. Two, and the caller says which (perf-jobs.ts --source):
--   prod   the production control plane, read nightly (claim, plan). Needs a read-only connection
--          string; see perf-jobs.ts for the variable it reads.
--   floor  the throwaway Postgres of a real-cloud nightly floor run (.github/workflows/
--          e2e-nightly.yml), whose only DEPLOY and DESTROY are the floor shape on one cloud: that is
--          what the DEPLOY / DESTROY floor rows measure (the spec's "nightly bundles").

\if :{?window_days}
\else
\set window_days 28
\endif

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

WITH
win AS (
	SELECT now() - make_interval(days => :'window_days'::int) AS since
),
j AS (
	SELECT
		jb.job_type::text AS job_type,
		jb.status::text AS status,
		jb.attempts,
		ci.provider::text AS provider,
		EXTRACT(EPOCH FROM (jb.claimed_at - jb.created_at))::float8 AS claim_s,
		EXTRACT(EPOCH FROM (jb.completed_at - COALESCE(jb.started_at, jb.claimed_at)))::float8 AS run_s,
		(
			r.operator::text = 'managed'
			AND EXISTS (
				SELECT 1
				FROM runner_usage_sessions s
				WHERE s.runner_id = r.id
					AND s.started_at > jb.created_at
					AND s.started_at <= jb.claimed_at
			)
		) AS cold
	FROM jobs jb
	LEFT JOIN runners r ON r.id = jb.runner_id
	LEFT JOIN cloud_identities ci ON ci.id = jb.cloud_identity_id
	WHERE jb.created_at >= (SELECT since FROM win)
),
claims AS (
	SELECT cold, claim_s
	FROM j
	WHERE claim_s IS NOT NULL AND claim_s >= 0 AND attempts = 0
),
runs AS (
	SELECT job_type, provider, run_s
	FROM j
	WHERE status = 'SUCCESS' AND run_s IS NOT NULL AND run_s >= 0
),
per_cloud AS (
	SELECT
		job_type,
		COALESCE(provider, 'unknown') AS provider,
		count(*) AS n,
		percentile_disc(0.5) WITHIN GROUP (ORDER BY run_s) AS p50,
		percentile_disc(0.95) WITHIN GROUP (ORDER BY run_s) AS p95,
		max(run_s) AS max
	FROM runs
	WHERE job_type IN ('DEPLOY', 'DESTROY')
	GROUP BY job_type, COALESCE(provider, 'unknown')
)
SELECT json_build_object(
	'schema', 'alethia.job-latency/v1',
	'window_days', :'window_days'::int,
	'measured_at', now(),
	'claim_warm', (
		SELECT json_build_object(
			'n', count(*),
			'p50', percentile_disc(0.5) WITHIN GROUP (ORDER BY claim_s),
			'p95', percentile_disc(0.95) WITHIN GROUP (ORDER BY claim_s)
		)
		FROM claims WHERE NOT cold
	),
	'claim_cold', (
		SELECT json_build_object(
			'n', count(*),
			'p50', percentile_disc(0.5) WITHIN GROUP (ORDER BY claim_s),
			'p95', percentile_disc(0.95) WITHIN GROUP (ORDER BY claim_s)
		)
		FROM claims WHERE cold
	),
	'plan', (
		SELECT json_build_object(
			'n', count(*),
			'p50', percentile_disc(0.5) WITHIN GROUP (ORDER BY run_s),
			'p95', percentile_disc(0.95) WITHIN GROUP (ORDER BY run_s)
		)
		FROM runs WHERE job_type = 'PLAN'
	),
	'deploy', COALESCE((
		SELECT json_agg(json_build_object('provider', provider, 'n', n, 'p50', p50, 'p95', p95, 'max', max) ORDER BY provider)
		FROM per_cloud WHERE job_type = 'DEPLOY'
	), '[]'::json),
	'destroy', COALESCE((
		SELECT json_agg(json_build_object('provider', provider, 'n', n, 'p50', p50, 'p95', p95, 'max', max) ORDER BY provider)
		FROM per_cloud WHERE job_type = 'DESTROY'
	), '[]'::json)
);

ROLLBACK;
