-- Programmables: least-privilege app role + grants, updated_at
-- triggers, the SECURITY DEFINER queue RPCs (token-hash authed; on the renamed
-- jobs/runners tables), and the per-owner RLS backstop. Idempotent — applied via
-- the migrate runner's .unsafe() after the schema migration. Runs as superuser.

-- ── App role (RLS-enforced). Password set by the migrate runner from env. ──
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    CREATE ROLE alethia_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO alethia_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO alethia_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO alethia_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO alethia_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO alethia_app;

-- ── updated_at trigger ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY[
    'projects', 'project_environments', 'project_fabrics', 'project_preview_config', 'project_network', 'project_cluster', 'project_dns',
    'project_repositories', 'project_databases', 'project_caches', 'project_queues', 'project_topics',
    'project_nosql_tables', 'project_container_registries', 'project_helm_registries', 'project_secrets',
    'project_storage_buckets', 'project_chart_workloads', 'jobs',
    'environment_protection_rules', 'environment_promotions',
    'support_cases', 'deployments', 'cluster_upgrade_runs',
    'backup_policies', 'restore_runs', 'restore_drills', 'previews', 'service_secret_env'
  ]) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_updated_at ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_updated_at BEFORE UPDATE ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.update_updated_at()', tbl);
  END LOOP;
END $$;

-- Projects are top-level; an earlier per-job consistency trigger + its function are
-- dropped by migration. Jobs scope by org_id.
DROP TRIGGER IF EXISTS jobs_sync_zone ON public.jobs;
DROP FUNCTION IF EXISTS public.jobs_sync_zone();

-- ── Push dispatch: wake runners the instant a job becomes claimable, instead of
-- waiting on their poll. Fires on insert and on requeue (status→QUEUED, e.g.
-- recover_stale_jobs). Payload carries identifiers only; connected runners react by
-- calling claim_next_job (FOR UPDATE SKIP LOCKED dedupes the race). ──
CREATE OR REPLACE FUNCTION public.notify_runner_wake()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_notify('runner_wake', json_build_object(
    'job_id', NEW.id,
    'cloud_identity_id', NEW.cloud_identity_id,
    'assigned_runner_id', NEW.assigned_runner_id
  )::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS jobs_runner_wake ON public.jobs;
CREATE TRIGGER jobs_runner_wake
  AFTER INSERT OR UPDATE OF status ON public.jobs
  FOR EACH ROW WHEN (NEW.status = 'QUEUED')
  EXECUTE FUNCTION public.notify_runner_wake();

-- ── The console's real-time bus (#6115, ADR 0005 D3 + §10). A change the UI shows becomes ONE
-- pg_notify on `alethia_change` carrying identifiers only — {t: topic, id, o: org_id, u: user_id,
-- p: project_id} — far under the 8000-byte payload cap. Each console process holds one LISTEN
-- connection (lib/realtime/bus.ts), routes the notice to the streams whose RLS arms could read that
-- row (lib/realtime/routing.ts) and sends them a {t, id} invalidation hint; o/u/p never leave the
-- server. Triggers, not app code, because most writers of these rows are the runner's SQL RPCs, which
-- never pass through Next.
--
-- The UPDATE trigger fires only when a column the UI renders CHANGED (`IS DISTINCT FROM` over the
-- row tuple, ADR 0005 §10 R5). That is what keeps the high-frequency writers silent:
--   · claim_next_job / runner_heartbeat / runner_present write `runners`, not `jobs`;
--   · insert_job_log stamps jobs.progress_at (not listed) at most once per 55s;
--   · update_job_status re-posting PROCESSING with NULL metadata changes no listed column
--     (started_at is already set; progress_at and updated_at are not listed).
-- A real state change (QUEUED→CLAIMED, PROCESSING→SUCCESS, a stage's execution_metadata) emits
-- exactly one notice. tests/integration/realtime-notify.test.ts pins each of those, both ways.
--
-- NOTIFY is transactional: it is delivered at COMMIT, and not at all on rollback. It also takes a
-- database-wide lock at commit, which is why scripts/bench-notify-commit.mjs exists (ADR 0005 §10).
--
-- No migration: a trigger on existing columns changes no table shape, and migrate.mjs re-applies
-- this file on every migrate. Other topics add their own thin per-table trigger functions calling
-- emit_change() in their own lanes; this file is shared, so those land one at a time.
CREATE OR REPLACE FUNCTION public.emit_change(
  p_topic text, p_id uuid, p_org uuid, p_user uuid, p_project uuid
) RETURNS void LANGUAGE sql AS $$
  SELECT pg_notify('alethia_change', json_build_object(
    't', p_topic, 'id', p_id, 'o', p_org, 'u', p_user, 'p', p_project
  )::text);
$$;

-- The jobs-shaped notifier: the row carries id, org_id, user_id and project_id. On UPDATE the OLD
-- project_id is the fallback, so a job whose project was deleted (ON DELETE SET NULL) still routes
-- through the project the reader last saw it under; on DELETE the OLD row is the only row there is.
CREATE OR REPLACE FUNCTION public.notify_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change(TG_ARGV[0], OLD.id, OLD.org_id, OLD.user_id, OLD.project_id);
  ELSE
    PERFORM public.emit_change(TG_ARGV[0], NEW.id, NEW.org_id, NEW.user_id,
      COALESCE(NEW.project_id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.project_id END));
  END IF;
  RETURN NULL;
END;
$$;

-- Two triggers, not one: an INSERT trigger's WHEN may not reference OLD. The column list is the jobs
-- UI's (components/jobs/columns.tsx + the job detail page), plus verify_override — a recorded
-- verification waiver, which the Evidence page lists (#6126). Deliberately NOT listed: progress_at and
-- updated_at (heartbeat-like), claimed_at and attempts (they move with status), usage_reported_at,
-- priority, provider, assigned_runner_id, traceparent, required_capabilities (derived by a trigger,
-- rendered nowhere), and org_id (a backfill-only write).
DROP TRIGGER IF EXISTS jobs_notify_change_upd ON public.jobs;
CREATE TRIGGER jobs_notify_change_upd
  AFTER UPDATE ON public.jobs
  FOR EACH ROW WHEN (
    (OLD.status, OLD.error_message, OLD.runner_id, OLD.started_at, OLD.completed_at,
     OLD.project_id, OLD.environment_id, OLD.execution_metadata, OLD.verify_override)
    IS DISTINCT FROM
    (NEW.status, NEW.error_message, NEW.runner_id, NEW.started_at, NEW.completed_at,
     NEW.project_id, NEW.environment_id, NEW.execution_metadata, NEW.verify_override)
  )
  EXECUTE FUNCTION public.notify_change('jobs');

DROP TRIGGER IF EXISTS jobs_notify_change_insdel ON public.jobs;
CREATE TRIGGER jobs_notify_change_insdel
  AFTER INSERT OR DELETE ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.notify_change('jobs');

-- ── Billing hints (#6127). The `billing` topic: the org's billing record and its mirrored invoices.
-- Written by the Stripe webhook (plan, status, period, the subscription event watermark), by the
-- billing page's own controls (the usage pause, the AI spend limits) and by the invoice mirror —
-- rare, so a trigger is the right producer: it catches every writer. The billing reads it refreshes
-- include Stripe-backed ones (the plan card reads the subscription, cached server-side).
--
-- The `usage` topic (AI spend) is NOT a trigger. An AI hold is written inside the transaction that
-- holds the org's AI-budget lock, and a notifying commit serialises with every other notifying
-- commit, so its producer is the app-layer `emitUsageHint` (lib/realtime/usage-hint.ts): after the
-- commit, outside the lock, at most once per 30 s per org. The two DROPs below remove the AI-ledger
-- triggers an earlier revision of this file created, wherever it was applied.
--
-- A billing notice routes on the org arm, unfiltered, and carries NO row id
-- (lib/realtime/routing.ts). No migration, as above: triggers on existing columns change no shape.
DROP TRIGGER IF EXISTS ai_usage_ledger_notify_change_upd ON public.ai_usage_ledger;
DROP TRIGGER IF EXISTS ai_usage_ledger_notify_change_insdel ON public.ai_usage_ledger;
DROP TRIGGER IF EXISTS ai_credit_grant_notify_change ON public.ai_credit_grant;
DROP FUNCTION IF EXISTS public.notify_ai_usage_change();

CREATE OR REPLACE FUNCTION public.notify_billing_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.emit_change('billing', NULL,
    CASE WHEN TG_OP = 'DELETE' THEN OLD.organization_id ELSE NEW.organization_id END, NULL, NULL);
  RETURN NULL;
END;
$$;

-- The billing record: the columns a billing or usage page renders, or that change what Stripe says
-- (the two event watermarks move on EVERY applied subscription event, including a cancel-at-period-
-- end flip that changes no other column here). Deliberately NOT listed: updated_at, welcomed_at,
-- the payer declaration (payer_capacity, billing_country, authority_attestation) — none is shown.
DROP TRIGGER IF EXISTS organization_billing_notify_change_upd ON public.organization_billing;
CREATE TRIGGER organization_billing_notify_change_upd
  AFTER UPDATE ON public.organization_billing
  FOR EACH ROW WHEN (
    (OLD.plan, OLD.status, OLD.seats, OLD.current_period_start, OLD.current_period_end,
     OLD.stripe_customer_id, OLD.stripe_subscription_id, OLD.stripe_subscription_event_at,
     OLD.usage_hard_cap, OLD.ai_tier, OLD.ai_subscription_status, OLD.ai_stripe_subscription_event_at,
     OLD.ai_org_weekly_cap_credits, OLD.ai_per_user_weekly_cap_credits)
    IS DISTINCT FROM
    (NEW.plan, NEW.status, NEW.seats, NEW.current_period_start, NEW.current_period_end,
     NEW.stripe_customer_id, NEW.stripe_subscription_id, NEW.stripe_subscription_event_at,
     NEW.usage_hard_cap, NEW.ai_tier, NEW.ai_subscription_status, NEW.ai_stripe_subscription_event_at,
     NEW.ai_org_weekly_cap_credits, NEW.ai_per_user_weekly_cap_credits)
  )
  EXECUTE FUNCTION public.notify_billing_change();

DROP TRIGGER IF EXISTS organization_billing_notify_change_insdel ON public.organization_billing;
CREATE TRIGGER organization_billing_notify_change_insdel
  AFTER INSERT OR DELETE ON public.organization_billing
  FOR EACH ROW EXECUTE FUNCTION public.notify_billing_change();

-- The invoice mirror: a new invoice, or a change to what the invoices table shows. updated_at and
-- the Stripe ids are not shown.
DROP TRIGGER IF EXISTS invoice_notify_change_upd ON public.invoice;
CREATE TRIGGER invoice_notify_change_upd
  AFTER UPDATE ON public.invoice
  FOR EACH ROW WHEN (
    (OLD.number, OLD.status, OLD.amount_total, OLD.currency, OLD.period_start, OLD.period_end,
     OLD.description, OLD.pdf_key, OLD.hosted_invoice_url, OLD.paid_at)
    IS DISTINCT FROM
    (NEW.number, NEW.status, NEW.amount_total, NEW.currency, NEW.period_start, NEW.period_end,
     NEW.description, NEW.pdf_key, NEW.hosted_invoice_url, NEW.paid_at)
  )
  EXECUTE FUNCTION public.notify_billing_change();

DROP TRIGGER IF EXISTS invoice_notify_change_insdel ON public.invoice;
CREATE TRIGGER invoice_notify_change_insdel
  AFTER INSERT OR DELETE ON public.invoice
  FOR EACH ROW EXECUTE FUNCTION public.notify_billing_change();

-- The `runners` topic (#6123). A runner row carries no project_id, so it has its own notifier: id,
-- org_id, user_id (managed runners: both NULL → the bus's `platform` key; lib/realtime/routing.ts).
--
-- The UPDATE column list is what a runner surface renders (the runner card, the Versions panel, the
-- pickers, a managed pool's version/location tallies). Deliberately NOT listed, so the runner's own
-- high-frequency writes stay SILENT (ADR 0005 §10 R5):
--   · last_heartbeat — runner_heartbeat, runner_present and claim_next_job stamp it every few seconds
--     and SET status = 'ONLINE' on a runner that is already ONLINE (no change, so no notice); all
--     three leave a DRAINING runner DRAINING, so a draining runner's heartbeats are silent too;
--     runner_heartbeat's COALESCEd version/release_id/supported_providers are unchanged unless the
--     runner really reports something new — which is then exactly one notice;
--   · capabilities and last_claim_at — stamped by claim_next_job (and capabilities by runner_heartbeat)
--     on every request, and rendered nowhere (#6458);
--   · token_hash (a credential, never rendered), mode (deprecated), created_at, user_id, org_id.
-- tests/integration/realtime-notify-runners.test.ts drives the real RPCs: a heartbeat and a presence
-- ping emit zero; an OFFLINE→ONLINE flip, a sweep to OFFLINE and a new reported version emit one.
CREATE OR REPLACE FUNCTION public.notify_runner_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('runners', OLD.id, OLD.org_id, OLD.user_id, NULL);
  ELSE
    PERFORM public.emit_change('runners', NEW.id, NEW.org_id, NEW.user_id, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS runners_notify_change_upd ON public.runners;
CREATE TRIGGER runners_notify_change_upd
  AFTER UPDATE ON public.runners
  FOR EACH ROW WHEN (
    (OLD.name, OLD.status, OLD.provisioning, OLD.version, OLD.release_id, OLD.target_release_id,
     OLD.is_default, OLD.location, OLD.cloud_identity_id, OLD.supported_providers, OLD.metadata)
    IS DISTINCT FROM
    (NEW.name, NEW.status, NEW.provisioning, NEW.version, NEW.release_id, NEW.target_release_id,
     NEW.is_default, NEW.location, NEW.cloud_identity_id, NEW.supported_providers, NEW.metadata)
  )
  EXECUTE FUNCTION public.notify_runner_change();

DROP TRIGGER IF EXISTS runners_notify_change_insdel ON public.runners;
CREATE TRIGGER runners_notify_change_insdel
  AFTER INSERT OR DELETE ON public.runners
  FOR EACH ROW EXECUTE FUNCTION public.notify_runner_change();

-- BEGIN runner-metadata-credential-scrub
-- Runner metadata keeps no deploy credential at rest (#6123). A deploy config records what a
-- DEPLOY_RUNNER job was given (region, image, size); the runner's credential is minted at claim time
-- and never belongs there (lib/runners/lifecycle-token.ts), and the metadata route strips it on write.
-- This removes the key from any row that still carries it. Idempotent: a second run matches no row.
-- It reports a COUNT only, never a value, and it must never fail a migrate — a failure is a NOTICE.
-- tests/integration/runner-metadata-scrub.test.ts runs this exact block (between the BEGIN/END
-- markers) against a seeded row, twice.
DO $$
DECLARE scrubbed integer;
BEGIN
  UPDATE public.runners
     SET metadata = metadata #- '{deploy_config,runner_token}'
   WHERE jsonb_typeof(metadata -> 'deploy_config') = 'object'
     AND (metadata -> 'deploy_config') ? 'runner_token';
  GET DIAGNOSTICS scrubbed = ROW_COUNT;
  IF scrubbed > 0 THEN
    RAISE NOTICE 'runner metadata: removed a stored deploy credential from % row(s)', scrubbed;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'runner metadata credential scrub skipped (%)', SQLSTATE;
END $$;
-- END runner-metadata-credential-scrub

-- The `fleet` topic (#6123): a warm pool's configuration. fleet_pools has no org, so every notice is
-- a `platform` one, heard only by a stream whose actor may view runners on a self-managed
-- deployment. updated_at is not listed (it moves with every listed column). Not triggered, on
-- purpose: fleet_actions (the scaler appends a decision on every pass and no console surface reads
-- it — the runner rows those decisions create or drain are `runners` notices) and fleet_leader (the
-- controller renews its lease every tick).
CREATE OR REPLACE FUNCTION public.notify_fleet_pool_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('fleet', OLD.id, NULL, NULL, NULL);
  ELSE
    PERFORM public.emit_change('fleet', NEW.id, NULL, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS fleet_pools_notify_change_upd ON public.fleet_pools;
CREATE TRIGGER fleet_pools_notify_change_upd
  AFTER UPDATE ON public.fleet_pools
  FOR EACH ROW WHEN (
    (OLD.name, OLD.warm_min, OLD.max, OLD.slots_per_runner, OLD.locations, OLD.min_per_location,
     OLD.surge, OLD.buffer, OLD.scale_down_grace_ticks, OLD.version, OLD.channel, OLD.enabled,
     OLD.deleting)
    IS DISTINCT FROM
    (NEW.name, NEW.warm_min, NEW.max, NEW.slots_per_runner, NEW.locations, NEW.min_per_location,
     NEW.surge, NEW.buffer, NEW.scale_down_grace_ticks, NEW.version, NEW.channel, NEW.enabled,
     NEW.deleting)
  )
  EXECUTE FUNCTION public.notify_fleet_pool_change();

DROP TRIGGER IF EXISTS fleet_pools_notify_change_insdel ON public.fleet_pools;
CREATE TRIGGER fleet_pools_notify_change_insdel
  AFTER INSERT OR DELETE ON public.fleet_pools
  FOR EACH ROW EXECUTE FUNCTION public.notify_fleet_pool_change();

-- ── Queue RPCs (SECURITY DEFINER, token-hash authed). On the renamed
-- jobs/runners tables; runner_id is clean uuid (no ::text casts). ──
-- ── Scheduler quotas (ADR 20). Plan → {priority band, concurrency cap}, read from
-- organization_billing with community as the fallback (no row, or status not live).
-- Authoritative in SQL so claim_next_job enforces them atomically. ──
CREATE OR REPLACE FUNCTION public.org_effective_plan(p_org_id uuid)
RETURNS public.billing_plan LANGUAGE plpgsql STABLE AS $$
DECLARE v public.billing_plan;
BEGIN
  -- An off-provider grant (no plan subscription at any provider) past its current_period_end is Hobby
  -- — the SQL form of isManualGrantExpired (lib/billing/plan.ts), so a
  -- lapsed gift, trial or Early Access grant stops claiming at its plan's cap the moment it lapses,
  -- not when a sweep next writes the row down.
  SELECT CASE
           WHEN ob.status IN ('active', 'trialing')
                AND NOT (ob.stripe_subscription_id IS NULL AND ob.paddle_subscription_id IS NULL
                         AND ob.current_period_end IS NOT NULL AND ob.current_period_end < now())
             THEN ob.plan
           ELSE 'community'::public.billing_plan END
    INTO v FROM public.organization_billing ob WHERE ob.organization_id = p_org_id;
  RETURN COALESCE(v, 'community'::public.billing_plan);
END;
$$;

CREATE OR REPLACE FUNCTION public.plan_priority(p public.billing_plan)
RETURNS smallint LANGUAGE sql IMMUTABLE AS $$
  SELECT (CASE p WHEN 'enterprise' THEN 30
                 WHEN 'pro' THEN 10 ELSE 0 END)::smallint;
$$;

-- NULL = unlimited.
CREATE OR REPLACE FUNCTION public.plan_max_concurrency(p public.billing_plan)
RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p WHEN 'enterprise' THEN NULL
                WHEN 'pro' THEN 8 ELSE 2 END;
$$;

-- Interactive job types jump ahead of batch ones, within the plan band (gap = 10).
-- MINT_KUBECONFIG (#5281) is as interactive as a PLAN: a person is polling for it, inside a 10-minute
-- window after which the request expires unclaimed, and it runs no tofu.
CREATE OR REPLACE FUNCTION public.jobtype_priority_bump(jt public.provision_job_type)
RETURNS smallint LANGUAGE sql IMMUTABLE AS $$
  SELECT (CASE jt
    WHEN 'PLAN' THEN 3
    WHEN 'MINT_KUBECONFIG' THEN 3
    WHEN 'DEPLOY_RUNNER' THEN 2
    WHEN 'UPDATE_RUNNER' THEN 2
    WHEN 'DESTROY_RUNNER' THEN 2
    ELSE 0 END)::smallint;
$$;

-- An org's in-flight jobs on the SHARED managed pool (the cap + fairness metric).
--
-- Plus a TEST organization's phantom in-flight count (#7985, lib/test-org/usage-offset.ts): staff
-- apply a "near the limit" or "over the limit" preset to a test organization, and the claim queue
-- must then hold its jobs exactly as it holds a real customer's at the cap. The phantom is ADDED to
-- the measured count, so the cap comparison below is unchanged. `test_organization` has a row only
-- for a flagged organization, so every other org adds 0. Read with the definer's rights: the only
-- caller is claim_next_job (SECURITY DEFINER), and the app role holds no grant on the table.
CREATE OR REPLACE FUNCTION public.org_managed_inflight(p_org_id uuid)
RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT (SELECT count(*)::int FROM public.jobs k
          JOIN public.runners r ON r.id = k.runner_id
          WHERE k.org_id = p_org_id
            AND k.status IN ('CLAIMED', 'PROCESSING')
            AND r.operator = 'managed')
       + COALESCE((SELECT t.phantom_inflight_jobs FROM public.test_organization t
                   WHERE t.organization_id = p_org_id), 0);
$$;

-- ── After a gift or an Enterprise contract ends (#7984, #8083, #8143) ──
--
-- An org whose gifted plan ended and left it on Hobby (lib/gifts/read-only.ts): it held its plan through
-- a gift or pass (an own-layer plan_credit that has ended, none still running), carries no plan
-- subscription, and is on community now. An Enterprise contract whose grace ran out
-- (lib/enterprise-plan/contract-end.ts) lapses its org the same way: a contract activation that has
-- ended, with no activation scheduled or running for it.
--
-- THE RULE (ruling of 2026-11-28: "runners finish the jobs already running but take no new ones beyond
-- the limits"; "nothing is deleted"), decided here and only here, inside claim_next_job:
--   · A job that tears infrastructure down or only reads it (lapse_exempt_job_type) is ALWAYS claimable
--     (one exception, not a lapse rule: a staff incident switch-off of the org's own runners holds them),
--     on the org's own runners and on the managed pool, whatever the plan cap. Teardown and state
--     repair (lapse_teardown_job_type) never wait at all; the read-only ones are held only to their own
--     cap (lapse_readonly_concurrency, 4 in flight across every runner, #8153), so a lapsed org cannot
--     run more of them at once on the shared pool than that. A gift ending must never leave
--     a customer paying their cloud for resources they can no longer remove, or unable to plan, check
--     drift or repair a stuck state on them.
--   · Every other job type follows Hobby's limits. Hobby's concurrency is 2 jobs at a time across the
--     org (plan_max_concurrency('community'), the same number as lib/billing/plan.ts
--     COMMUNITY_ENTITLEMENTS.quotas.maxConcurrentJobs), counted over EVERY runner.
--   · Hobby does not include bring-your-own runners (COMMUNITY_ENTITLEMENTS.byoRunners = false; the ee/
--     plan ladder turns them on at Pro). So the org's own runners get a wind-down window
--     (lapse_wind_down, 14 days from the lapse) at Hobby's concurrency, and after it they refuse such a
--     job. A refused job that nobody else could run (assigned to the runner, or requiring a self runner)
--     is FAILED with lapsed_refusal_reason, which the console shows on the job; one the managed pool can
--     run is left for it, since the managed pool is part of Hobby.
--   · Lapsed-org admission is serialized per org with claim_admission_lock, and re-decided while
--     holding it, so concurrent claimers cannot together pass Hobby's concurrency.

-- (Except under a staff incident switch-off of bring-your-own runners, which holds every job on the
-- org's own runners, teardown included: see org_byo_switched_off.)
-- The job types a lapsed org may always claim: teardown (DESTROY, DESTROY_RUNNER), break-glass state
-- repair (STATE_SURGERY), and the jobs that only read or report on what exists (PLAN, DETECT_DRIFT,
-- AUDIT, PROBE_CLUSTER, MINT_KUBECONFIG, and IAC_SCAN, whose result gates a PLAN or DESTROY). A list of
-- exemptions, not of gated types: a job type added later follows Hobby's limits until someone decides
-- otherwise here (tests/lib/gifts/lapsed-claim-rule.test.ts makes that decision explicit per type).
CREATE OR REPLACE FUNCTION public.lapse_exempt_job_type(jt public.provision_job_type)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jt IN ('DESTROY', 'DESTROY_RUNNER', 'STATE_SURGERY', 'PLAN', 'DETECT_DRIFT', 'AUDIT',
                'PROBE_CLUSTER', 'MINT_KUBECONFIG', 'IAC_SCAN');
$$;

-- The exempt job types that never wait, not even for the read-only cap below: teardown and state repair.
CREATE OR REPLACE FUNCTION public.lapse_teardown_job_type(jt public.provision_job_type)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jt IN ('DESTROY', 'DESTROY_RUNNER', 'STATE_SURGERY');
$$;

-- How many of a lapsed org's exempt read-only jobs (exempt, not teardown) may be in flight at once,
-- across every runner (#8153). The one place this number lives.
CREATE OR REPLACE FUNCTION public.lapse_readonly_concurrency()
RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT 4;
$$;

-- How long after the lapse the org's own runners keep taking other jobs at Hobby's concurrency.
CREATE OR REPLACE FUNCTION public.lapse_wind_down()
RETURNS interval LANGUAGE sql IMMUTABLE AS $$
  SELECT interval '14 days';
$$;

-- When the org's last gift or pass ended, if one held its plan and none is still running; else NULL.
CREATE OR REPLACE FUNCTION public.org_gift_lapsed_at(p_org_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM public.plan_credit c
                                WHERE c.organization_id = p_org_id
                                  AND c.mode IN ('granted', 'extended') AND c.ends_at > now())
              THEN (SELECT max(c.ends_at) FROM public.plan_credit c
                     WHERE c.organization_id = p_org_id
                       AND c.mode IN ('granted', 'extended') AND c.ends_at <= now())
         END;
$$;

-- When the org's last Enterprise contract ended (its grace ran out), if none is scheduled or running; else NULL.
CREATE OR REPLACE FUNCTION public.org_contract_lapsed_at(p_org_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM public.enterprise_activation e
                                WHERE e.organization_id = p_org_id AND e.state IN ('scheduled', 'active'))
              THEN (SELECT max(COALESCE(e.ended_at, e.updated_at)) FROM public.enterprise_activation e
                     WHERE e.organization_id = p_org_id AND e.kind = 'contract' AND e.state = 'ended')
         END;
$$;

-- When the org lapsed to Hobby from a gift or a contract, or NULL when it has not: the later of the two
-- ends, only while no plan subscription came after it and the org is on community now.
CREATE OR REPLACE FUNCTION public.org_lapsed_since(p_org_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM public.organization_billing ob
                                WHERE ob.organization_id = p_org_id
                                  AND (ob.stripe_subscription_id IS NOT NULL OR ob.paddle_subscription_id IS NOT NULL))
                   AND public.org_effective_plan(p_org_id) = 'community'::public.billing_plan
              THEN GREATEST(public.org_gift_lapsed_at(p_org_id), public.org_contract_lapsed_at(p_org_id))
         END;
$$;

-- Whether the org is lapsed (see org_lapsed_since). Cheap for every other org: the probes find nothing.
CREATE OR REPLACE FUNCTION public.org_gift_lapsed(p_org_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.org_lapsed_since(p_org_id) IS NOT NULL;
$$;

-- An org's in-flight jobs on EVERY runner, its own and the managed pool's, plus a test org's phantom
-- in-flight count (as org_managed_inflight adds it). What Hobby's concurrency is measured against for a
-- lapsed org. Read with the definer's rights: the only caller is claim_next_job.
CREATE OR REPLACE FUNCTION public.org_inflight(p_org_id uuid)
RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT (SELECT count(*)::int FROM public.jobs k
          WHERE k.org_id = p_org_id AND k.status IN ('CLAIMED', 'PROCESSING'))
       + COALESCE((SELECT t.phantom_inflight_jobs FROM public.test_organization t
                   WHERE t.organization_id = p_org_id), 0);
$$;

-- ── Bring-your-own runners in the entitlements ledger ──
--
-- `byoRunners` is a switch the ledger routes (lib/entitlements/routed.ts), so the claim reads the same
-- grants the resolver composes (ee/src/entitlements/compose.ts), in the same order:
--   · a live STAFF switch-off (an abuse or security incident, lib/entitlements/staff.ts) wins over
--     everything: the org's own runners claim NOTHING new, teardown included, because in an incident
--     the runner itself may be what is compromised. Jobs already running finish. A job only those
--     runners could run stays QUEUED, never failed, so revoking the switch-off resumes it untouched;
--     a job the managed pool can run is left for the managed pool, as it always could be.
--   · a live ENABLE (staff, contract or experiment) gives a lapsed org its own runners back past the
--     wind-down; without one, the plan decides, exactly as before.
-- "Live" is readLiveGrants' window (lib/entitlements/ledger.ts): not revoked, started, not ended.
-- Read with the definer's rights: the only caller is claim_next_job (SECURITY DEFINER), and the app
-- role holds no grant on entitlement_grant.
CREATE OR REPLACE FUNCTION public.org_byo_grant_live(p_org_id uuid, p_effect text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.entitlement_grant g
                  WHERE g.organization_id = p_org_id AND g.feature_key = 'byoRunners'
                    AND g.effect = p_effect AND g.revoked_at IS NULL
                    AND g.valid_from <= now() AND (g.valid_until IS NULL OR g.valid_until > now()));
$$;

-- Whether staff switched the org's own runners off (a live `disable` grant on byoRunners).
CREATE OR REPLACE FUNCTION public.org_byo_switched_off(p_org_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.org_byo_grant_live(p_org_id, 'disable');
$$;

-- Whether a grant gives the org its own runners beyond its plan (a live `enable` grant on byoRunners).
CREATE OR REPLACE FUNCTION public.org_byo_granted(p_org_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.org_byo_grant_live(p_org_id, 'enable');
$$;

-- What a runner of `p_operator` may do with a QUEUED job of `p_type` in `p_org_id`, under the rule above:
--   'admit'  — claim it (every org that is not lapsed, and teardown always, but for the switch-off below);
--   'wait'   — leave it QUEUED: the lapsed org already runs Hobby's concurrency, or, for an exempt
--              read-only job, lapse_readonly_concurrency of them;
--   'refuse' — the org's own runner, past the wind-down: never claim it to run.
-- A staff switch-off of the org's own runners comes first ('wait' for a self runner, teardown
-- included; see org_byo_switched_off). Then teardown, decided before any other lookup, never waits.
CREATE OR REPLACE FUNCTION public.lapsed_claim_verdict(
    p_org_id uuid, p_type public.provision_job_type, p_operator public.runner_operator
) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE v_since timestamptz;
BEGIN
  IF p_org_id IS NULL THEN RETURN 'admit'; END IF;
  -- Nested so the ledger is read only for a self runner: the managed pool never asks.
  IF p_operator = 'self' THEN
    IF public.org_byo_switched_off(p_org_id) THEN RETURN 'wait'; END IF;
  END IF;
  IF public.lapse_teardown_job_type(p_type) THEN RETURN 'admit'; END IF;
  v_since := public.org_lapsed_since(p_org_id);
  IF v_since IS NULL THEN RETURN 'admit'; END IF;
  IF public.lapse_exempt_job_type(p_type) THEN
    -- Read-only: never refused and never behind Hobby's cap, but held to its own.
    IF (SELECT count(*) FROM public.jobs k
         WHERE k.org_id = p_org_id AND k.status IN ('CLAIMED', 'PROCESSING')
           AND public.lapse_exempt_job_type(k.job_type) AND NOT public.lapse_teardown_job_type(k.job_type))
       >= public.lapse_readonly_concurrency() THEN
      RETURN 'wait';
    END IF;
    RETURN 'admit';
  END IF;
  -- A live enable grant on byoRunners keeps the org's own runners past the wind-down.
  IF NOT public.org_byo_granted(p_org_id) THEN
    IF p_operator = 'self' AND now() >= v_since + public.lapse_wind_down() THEN RETURN 'refuse'; END IF;
  END IF;
  IF public.org_inflight(p_org_id) >= public.plan_max_concurrency('community'::public.billing_plan) THEN
    RETURN 'wait';
  END IF;
  RETURN 'admit';
END;
$$;

-- The reason a refused job is failed with, which the console shows on the job:
-- "Your gift ended on 12 Nov 2026. Restore Pro to deploy on your own runners; you can still plan and tear down."
CREATE OR REPLACE FUNCTION public.lapsed_refusal_reason(p_org_id uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT format('Your %s ended on %s. Restore Pro to deploy on your own runners; you can still plan and tear down.',
                CASE WHEN public.org_contract_lapsed_at(p_org_id) IS NOT NULL
                          AND public.org_contract_lapsed_at(p_org_id)
                              >= COALESCE(public.org_gift_lapsed_at(p_org_id), '-infinity'::timestamptz)
                     THEN 'Enterprise plan' ELSE 'gift' END,
                to_char(public.org_lapsed_since(p_org_id) AT TIME ZONE 'UTC', 'FMDD Mon YYYY'));
$$;

-- The per-org admission lock every capped claim takes before it re-decides under it: the managed
-- pool's plan cap and a lapsed org's Hobby concurrency, on either kind of runner. ONE key per org, so a
-- managed and a self claimer of the same org serialize against each other, and different orgs never
-- contend. The key keeps the string the managed pool used before it was shared. Transaction-scoped:
-- it releases when the one-statement claim commits.
CREATE OR REPLACE FUNCTION public.claim_admission_lock(p_org_id uuid)
RETURNS void LANGUAGE sql VOLATILE AS $$
  SELECT pg_advisory_xact_lock(hashtext('alethia:claim:managed:' || p_org_id::text)::bigint);
$$;

-- Derive provider (denormalized) + priority at insert. Named to fire AFTER
-- jobs_set_org_id (alpha order), so NEW.org_id is populated.
CREATE OR REPLACE FUNCTION public.jobs_set_scheduling()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.provider IS NULL AND NEW.cloud_identity_id IS NOT NULL THEN
    SELECT ci.provider INTO NEW.provider
    FROM public.cloud_identities ci WHERE ci.id = NEW.cloud_identity_id;
  END IF;
  NEW.priority := public.plan_priority(public.org_effective_plan(NEW.org_id))
                  + public.jobtype_priority_bump(NEW.job_type);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS jobs_set_scheduling ON public.jobs;
CREATE TRIGGER jobs_set_scheduling BEFORE INSERT ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.jobs_set_scheduling();

-- Backfill provider on existing rows (idempotent; old jobs are mostly terminal).
UPDATE public.jobs j SET provider = ci.provider
FROM public.cloud_identities ci
WHERE j.cloud_identity_id = ci.id AND j.provider IS NULL;

-- Job snapshots carry no runner token. A runner-lifecycle job's target token is minted when the job
-- is claimed and travels only in the claim response (lib/runners/lifecycle-token.ts); this removes
-- the key from rows written before that. SETTLED rows only: an in-flight row keeps its signed
-- snapshot as enqueued, and a later migrate reaches it once it settles. A scrubbed row's signature no
-- longer describes its snapshot, so it is cleared — a NULL signature reads as unsigned
-- (lib/runners/snapshot-sig.ts), and a settled job is never claimed again. Idempotent: matches
-- nothing once no settled row carries the key. Only the runner-lifecycle job types ever carried it, so
-- the scan is narrowed to them.
UPDATE public.jobs
   SET config_snapshot = config_snapshot - 'runner_token',
       config_snapshot_sig = NULL
 WHERE job_type IN ('DEPLOY_RUNNER', 'UPDATE_RUNNER', 'DESTROY_RUNNER')
   AND config_snapshot ? 'runner_token'
   AND status NOT IN ('QUEUED', 'CLAIMED', 'PROCESSING');

-- TRUE iff another job currently holds the tofu state lock for this (project, environment) — i.e. a
-- live writer is mid-plan/apply/destroy on the very state file the candidate job would open.
--
-- Concurrency in this system was capped PER ORG, never per state object. Nothing stopped two jobs on
-- the SAME (project, environment) running at once, and the second one to reach tofu simply died on
-- "state already locked" — noisy but survivable — until the pair was an apply and a destroy. Observed
-- for real: a DESTROY was claimed while its own env's apply was still building, the destroy failed on
-- the lock, and the server the apply had already created was left billing outside any state file.
-- Concurrency limits are a fairness knob; THIS is the correctness one. Serialize on the object.
--
-- The holder's identity comes from the lock's job_id — joined back to its project/environment — so the
-- state-key format lives in exactly one place (lib/storage/tofu-state.ts) and cannot drift from a
-- string re-derived here.
--
-- A held lock now reliably means a LIVE writer: release_tofu_state_locks_for_job frees it the moment
-- the runner reports terminal (tofu has exited), so a killed apply no longer strands its lock for the
-- full 3h TTL. Without that release this guard would be a deadlock — a stranded lock would block the
-- very DESTROY sent to clean it up. The TTL and the break-glass force-release remain the backstops.
--
-- Scoped to project/environment jobs. Runner-lifecycle jobs (DEPLOY_RUNNER/DESTROY_RUNNER) key their
-- state on the target runner and carry NULL project/environment; they are not serialized here, and a
-- NULL is never treated as "matching" another NULL.
DROP FUNCTION IF EXISTS public.state_object_busy(UUID, UUID, UUID);
CREATE OR REPLACE FUNCTION public.state_object_busy(
    p_project_id UUID, p_environment_id UUID, p_job_id UUID
) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT p_project_id IS NOT NULL AND p_environment_id IS NOT NULL AND EXISTS (
        SELECT 1
          FROM public.tofu_state_locks l
          JOIN public.jobs hj ON hj.id = l.job_id
         WHERE l.expires_at > now()
           AND l.job_id <> p_job_id
           AND hj.project_id = p_project_id
           AND hj.environment_id = p_environment_id
    );
$$;

-- TRUE iff the candidate job is a DESTROY of a `dedicated` environment whose Fabric still hosts a LIVE
-- tenant placement — another environment on the same fabric_id, placed as `namespace`/`vcluster`, whose
-- status is anything but DRAFT or DESTROYED (#5249).
--
-- A dedicated environment OWNS its Fabric: the runner's DESTROY tears down the whole cluster
-- (packages/core/provisioner/destroy.go). Every namespace/vcluster environment placed on that Fabric
-- runs inside that cluster, and its own teardown — which is what deletes its per-namespace cloud
-- identity — needs the cluster to still exist (destroy_namespace.go mints a kubeconfig for it, and
-- fails closed when it cannot). Destroy the owner first and the tenants are orphaned and their
-- identities leak. So the owner's DESTROY is held QUEUED until its tenants are gone.
--
-- This is how a cascade's ORDER is enforced: destroyProject queues every tenant's DESTROY and the
-- owner's in one transaction, and this predicate — not timing, not queue position — is what makes the
-- owner go last. It is also the backstop for every way a tenant can be live while an owner DESTROY
-- sits in the queue that the enqueue-time refusal cannot see: a tenant DEPLOY queued AFTER the owner's
-- DESTROY was accepted (the refusal read no live tenants a moment earlier), and DESTROY paths that do
-- not go through destroyProject at all (the ephemeral reaper). DESTROYING and FAILED count as live: a destroy in flight has not finished,
-- and a failed one may have left resources behind. A tenant whose destroy FAILED therefore holds the
-- owner until it is destroyed (or the owner's job is cancelled) — visible, not silent: the destroy tree
-- (GET /api/cli/projects/:id/destroy-tree) names it under the owner's `waiting_on`.
--
-- NOT project-scoped, deliberately: a Fabric belongs to one project today, and the app-side read
-- (lib/queries/destroy-tree.ts, readLiveFabricTenants) IS scoped to it; this guard asks only what is
-- physically placed on the cluster. NOT a schema change: it reads columns that already exist.
-- `CASE` so the tenant scan runs only for a DESTROY candidate — every other job type short-circuits.
DROP FUNCTION IF EXISTS public.destroy_waits_on_tenants(public.provision_job_type, UUID);
CREATE OR REPLACE FUNCTION public.destroy_waits_on_tenants(
    p_job_type public.provision_job_type, p_environment_id UUID
) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT CASE
      WHEN p_job_type IS DISTINCT FROM 'DESTROY'::public.provision_job_type OR p_environment_id IS NULL
        THEN false
      ELSE EXISTS (
        SELECT 1
          FROM public.project_environments o
          JOIN public.project_environments t
            ON t.fabric_id = o.fabric_id
           AND t.id <> o.id
         WHERE o.id = p_environment_id
           AND o.placement_mode = 'dedicated'
           AND t.placement_mode <> 'dedicated'
           AND t.status NOT IN ('DRAFT', 'DESTROYED')
      )
    END;
$$;

-- The runner capabilities a job needs before a runner may be handed it (#6458). The SQL half of
-- apps/console/lib/runners/snapshot-capabilities.ts `refusalForRunner`: a DEPLOY whose snapshot holds an
-- OCI bring-your-own chart — an add-on marked `byo: true` whose `source` is not "git" — needs
-- `addon-byo-marker`; every other job needs nothing. The two are pinned to each other over the shared
-- fixtures in packages/core/types/testdata/snapshot-capabilities by
-- tests/integration/claim-capability-skip.test.ts, so a change to one without the other reds there.
-- Nested CASE, not AND: SQL does not promise AND's evaluation order, and jsonb_array_elements raises
-- on a non-array.
-- IAC-P2 (#9062, docs/design/iac-engine-selection.md §2.1): ANY job whose snapshot carries the
-- top-level `iac_engine` key also needs `iac-engine-select`. It is required, never stripped: a runner
-- without it would run its baked engine, which can be older than the one that last applied the
-- environment. `?` only on an object: on an array it would match a string element instead.
-- A job whose snapshot carries the top-level `resource_name` (a project created since the column
-- existed) needs `project-resource-name`, also required, never stripped: a runner without it would
-- name the project's cloud objects from the display name.
-- A job whose snapshot carries the top-level `environment_tier` (a plan or deploy of a Hetzner
-- production environment with no cluster yet, #10725) needs `environment-tier`, also required, never
-- stripped: a runner without it would build that cluster with one control-plane node for good.
CREATE OR REPLACE FUNCTION public.job_required_capabilities(
    p_job_type public.provision_job_type, p_snapshot JSONB
) RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
      WHEN p_job_type IS DISTINCT FROM 'DEPLOY'::public.provision_job_type
        OR jsonb_typeof(p_snapshot -> 'addons') IS DISTINCT FROM 'array'
        THEN ARRAY[]::TEXT[]
      ELSE CASE
        WHEN EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_snapshot -> 'addons') a
           WHERE jsonb_typeof(a) = 'object'
             AND a -> 'byo' = 'true'::jsonb
             AND (a -> 'source') IS DISTINCT FROM '"git"'::jsonb
        ) THEN ARRAY['addon-byo-marker']::TEXT[]
        ELSE ARRAY[]::TEXT[]
      END
    END
    || CASE
      WHEN jsonb_typeof(p_snapshot) = 'object' AND p_snapshot ? 'iac_engine'
        THEN ARRAY['iac-engine-select']::TEXT[]
      ELSE ARRAY[]::TEXT[]
    END
    || CASE
      WHEN jsonb_typeof(p_snapshot) = 'object' AND p_snapshot ? 'resource_name'
        THEN ARRAY['project-resource-name']::TEXT[]
      ELSE ARRAY[]::TEXT[]
    END
    || CASE
      WHEN jsonb_typeof(p_snapshot) = 'object' AND p_snapshot ? 'environment_tier'
        THEN ARRAY['environment-tier']::TEXT[]
      ELSE ARRAY[]::TEXT[]
    END
    || CASE
      -- #10685: a service's `public` or `hostname` (refusalForRunner's serviceExposureRefusal).
      -- Nested CASE: jsonb_array_elements raises on a non-array, and AND promises no order.
      WHEN jsonb_typeof(p_snapshot) = 'object' AND jsonb_typeof(p_snapshot -> 'services') = 'array'
        THEN CASE
          WHEN EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_snapshot -> 'services') s
             WHERE jsonb_typeof(s) = 'object' AND (s ? 'public' OR s ? 'hostname')
          ) THEN ARRAY['service-exposure']::TEXT[]
          ELSE ARRAY[]::TEXT[]
        END
      ELSE ARRAY[]::TEXT[]
    END;
$$;

-- jobs.required_capabilities is DERIVED, here, from job_type + config_snapshot — no enqueue site
-- writes it, so no enqueue site can forget it. Whatever an INSERT sets is overwritten, and so is a
-- direct UPDATE of the column itself: it is in the trigger's column list, so the stored value can
-- only ever be the derivation. Stored so
-- claim_next_job compares two arrays per candidate instead of reading every candidate's snapshot.
CREATE OR REPLACE FUNCTION public.jobs_set_required_capabilities()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.required_capabilities := public.job_required_capabilities(NEW.job_type, NEW.config_snapshot);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS jobs_set_required_capabilities ON public.jobs;
CREATE TRIGGER jobs_set_required_capabilities
  BEFORE INSERT OR UPDATE OF job_type, config_snapshot, required_capabilities ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.jobs_set_required_capabilities();

-- Backfill every row that can still be claimed, or requeued and then claimed: the column arrived
-- with its '{}' default on rows written before the trigger. Settled rows are never claimed again and
-- keep '{}'. Idempotent: matches nothing once every such row agrees with its snapshot.
UPDATE public.jobs
   SET required_capabilities = public.job_required_capabilities(job_type, config_snapshot)
 WHERE status IN ('QUEUED', 'CLAIMED', 'PROCESSING')
   AND required_capabilities IS DISTINCT FROM public.job_required_capabilities(job_type, config_snapshot);

-- How recently a runner must have been heard from to count as alive: the ONE definition of the
-- liveness window. live_runner_has_capabilities (heartbeat and claim poll) and recover_stale_jobs
-- (is a claimed job's runner still heartbeating?) both read it, so they cannot disagree about whether
-- a runner is there. It is not sweep_offline_runners' 45 s: that flips a silent runner OFFLINE; this
-- one decides whether to act on its absence.
CREATE OR REPLACE FUNCTION public.runner_liveness_window()
RETURNS INTERVAL LANGUAGE sql IMMUTABLE AS $$ SELECT INTERVAL '5 minutes' $$;

-- TRUE iff a LIVE runner that could claim this unassigned job advertises every capability in
-- p_required (#6458). This is what bounds claim_next_job's capability skip.
--
-- A runner without a capability a job needs skips the job — leaves it QUEUED — only while a runner
-- that HAS it is live in the job's pool, so in a mixed pool during a rollout the newer runner takes it.
-- Once none is, nobody else could run it either, so the incapable runner is handed it and the claim
-- route's refusalForRunner fails it through recordJobFailed with the "update the runner" reason —
-- rather than leaving it QUEUED forever, saying nothing. The question is about PRESENCE, not time: a
-- job held by another gate (state_object_busy, destroy_waits_on_tenants, the managed concurrency cap)
-- for any length of time is still skipped while a capable runner is live.
--
-- The pool is the set of runners claim_next_job would let take the job (an assignment aside):
--   · a managed runner, unless the job requires a self runner;
--   · a self runner of the job's org;
-- either way passing the same cloud-identity and provider filters the claim applies, read off the
-- runner row (the claim route passes runners.cloud_identity_id as p_cloud_identity_id). The legacy
-- personal-org arm of the self branch admits runner-lifecycle jobs only, which never need a capability.
-- LIVE = ONLINE (so not DRAINING, not OFFLINE) with a heartbeat inside runner_liveness_window (the
-- window recover_stale_jobs uses), AND claiming: it called the claim inside the same window (an idle runner
-- polls at least every 30 s) or it holds an in-flight job (a busy runner claims nothing until it is
-- done). A runner that heartbeats while its claim loop is wedged therefore stops holding the job once
-- the window passes — and so, while idle, does any runner whose claim poll is slower than the window. runners.capabilities is stamped on every claim and heartbeat, last_claim_at on every claim.
--
-- Not SECURITY DEFINER, and not executable by PUBLIC: it answers "does some org have a live runner
-- matching this identity and provider", which no caller other than claim_next_job (itself a definer,
-- so this runs with the owner's rights inside it) may ask.
CREATE OR REPLACE FUNCTION public.live_runner_has_capabilities(
    p_required TEXT[], p_org_id UUID, p_requires_self_runner BOOLEAN, p_cloud_identity_id UUID,
    p_provider public.cloud_provider
) RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = public AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.runners r
         WHERE r.capabilities @> p_required
           AND r.status = 'ONLINE'
           AND r.last_heartbeat > now() - public.runner_liveness_window()
           AND (
             r.last_claim_at > now() - public.runner_liveness_window()
             -- Served by the partial index idx_jobs_runner_inflight.
             OR EXISTS (
               SELECT 1 FROM public.jobs k
                WHERE k.runner_id = r.id AND k.status IN ('CLAIMED', 'PROCESSING')
             )
           )
           AND (r.cloud_identity_id IS NULL OR r.cloud_identity_id = p_cloud_identity_id)
           AND (r.supported_providers IS NULL OR p_provider IS NULL OR p_provider = ANY(r.supported_providers))
           AND (
             (r.operator = 'managed' AND NOT p_requires_self_runner)
             OR (r.operator = 'self' AND r.org_id = p_org_id)
           )
    );
$$;
REVOKE ALL ON FUNCTION public.live_runner_has_capabilities(TEXT[], UUID, BOOLEAN, UUID, public.cloud_provider) FROM PUBLIC;

-- Whether the managed pool's plan cap admits one more job of `p_type` for `p_org_id`: the plan has no
-- cap, the org's managed in-flight count is under it, or the job is one a lapsed org may always claim
-- (lapse_exempt_job_type — teardown and read-only work never waits behind the plan cap for such an org;
-- the read-only jobs are held to their own cap in lapsed_claim_verdict instead).
CREATE OR REPLACE FUNCTION public.managed_cap_admits(p_org_id uuid, p_type public.provision_job_type)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.plan_max_concurrency(public.org_effective_plan(p_org_id)) IS NULL
      OR public.org_managed_inflight(p_org_id)
         < public.plan_max_concurrency(public.org_effective_plan(p_org_id))
      OR (public.lapse_exempt_job_type(p_type) AND public.org_gift_lapsed(p_org_id));
$$;

-- The 3-argument form is dropped first: adding p_capabilities with a DEFAULT next to the old
-- signature would leave two overloads, and every 3-argument call would then be ambiguous.
DROP FUNCTION IF EXISTS public.claim_next_job(UUID, TEXT, UUID);
CREATE OR REPLACE FUNCTION public.claim_next_job(
    p_runner_id UUID, p_runner_token_hash TEXT, p_cloud_identity_id UUID DEFAULT NULL,
    p_capabilities TEXT[] DEFAULT NULL
) RETURNS SETOF public.jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_job_id UUID;
    v_org UUID;
    v_type public.provision_job_type;
    -- Whether no other runner could take the candidate: assigned to this one, or needing a self runner.
    v_only_here BOOLEAN;
    -- Whether the candidate came from the managed pool's capped Phase B.
    v_managed_pool BOOLEAN := false;
    v_verdict TEXT := 'admit';
    v_operator public.runner_operator;
    v_providers public.cloud_provider[];
    v_status public.runner_status;
    v_runner_org_id UUID;
    v_runner_user_id UUID;
BEGIN
    SELECT operator, supported_providers, status, org_id, user_id
      INTO v_operator, v_providers, v_status, v_runner_org_id, v_runner_user_id
      FROM public.runners
      WHERE id = p_runner_id AND token_hash = p_runner_token_hash;
    IF v_operator IS NULL THEN
        RAISE EXCEPTION 'Unauthorized runner';
    END IF;
    -- A DRAINING runner (being retired by the fleet controller for a version roll or
    -- scale-down) claims nothing — it finishes its current job, goes idle, gets reaped.
    -- Return before the ONLINE refresh so the drain isn't undone.
    IF v_status = 'DRAINING' THEN
        RETURN;
    END IF;
    -- capabilities: what this runner advertised on this request (NULL — a caller that passes none —
    -- keeps the last stamp). last_claim_at: this runner's claim loop is alive. Both are read by
    -- live_runner_has_capabilities for every other runner's claim.
    UPDATE public.runners
       SET last_heartbeat = now(), status = 'ONLINE'::public.runner_status,
           capabilities = COALESCE(p_capabilities, capabilities), last_claim_at = now()
     WHERE id = p_runner_id;
    PERFORM public.open_runner_session(p_runner_id);

    -- Each phase PICKS a candidate (row-locked FOR UPDATE SKIP LOCKED); admission below decides what
    -- happens to it. Every pick leaves out a job a lapsed org must wait with (lapsed_claim_verdict
    -- 'wait'), so a deploy held at Hobby's concurrency never shadows the teardown or plan behind it.

    -- Phase A: jobs explicitly assigned to this runner — highest precedence, priority-ordered.
    -- NOT capability-filtered, deliberately: no other runner may claim an assigned job, so skipping it
    -- here would only delay the same answer. The claim route's refusalForRunner fails it at once with
    -- the "update the runner" reason. For the same reason a job a lapsed org's own runner refuses
    -- ('refuse') IS picked here: nobody else could run it, so admission fails it with its reason.
    -- Even an EXPLICIT assignment must respect org boundaries for a self runner: assigned_runner_id
    -- is set from a caller-supplied value at enqueue (projects.ts / the DESTROY_RUNNER route) and is
    -- NOT validated to be same-org, so a user authorized on org X's project could queue an org-X job
    -- (carrying org X's decrypted cloud_identity) bound to a self runner they own in another org.
    -- The (managed OR same-org) guard is the fail-closed backstop: managed runners legitimately serve
    -- every org (org_id NULL, shared pool); a self runner may only take an assigned job in its OWN org.
    SELECT j.id, j.org_id, j.job_type, true INTO v_job_id, v_org, v_type, v_only_here
      FROM public.jobs j
      WHERE j.status = 'QUEUED' AND j.assigned_runner_id = p_runner_id
        AND (
          v_operator = 'managed'
          OR j.org_id = v_runner_org_id
          -- Pre-#3874 CLI runners were stamped into their owner's personal org.
          -- Admit only that exact legacy shape, only for lifecycle work created by
          -- the owner. The job remains in its active tenant for quota, visibility,
          -- evidence and serialization; arbitrary cross-tenant work stays closed.
          OR (
            v_operator = 'self'
            AND v_runner_org_id = v_runner_user_id
            AND j.user_id = v_runner_user_id
            AND j.job_type IN ('DEPLOY_RUNNER', 'UPDATE_RUNNER', 'DESTROY_RUNNER')
          )
        )
        -- Never open a state file another job is actively writing (see state_object_busy).
        AND NOT public.state_object_busy(j.project_id, j.environment_id, j.id)
        -- Never tear down a Fabric that live tenants are still placed on (see destroy_waits_on_tenants).
        AND NOT public.destroy_waits_on_tenants(j.job_type, j.environment_id)
        -- A lapsed org's job waits while it runs Hobby's concurrency (see lapsed_claim_verdict).
        AND public.lapsed_claim_verdict(j.org_id, j.job_type, v_operator) <> 'wait'
      ORDER BY j.priority DESC, j.created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED;

    -- Phase B: unassigned jobs.
    IF v_job_id IS NULL THEN
        IF v_operator = 'managed' THEN
            -- Shared pool: priority, then fair across orgs (fewest in-flight), then
            -- oldest; skip orgs already at their plan concurrency cap.
            --
            -- TOCTOU FIX: the cap gate below (org_managed_inflight < plan_max_concurrency)
            -- counts CLAIMED/PROCESSING rows, but FOR UPDATE SKIP LOCKED locks only the
            -- candidate JOB row, not the org's in-flight set. Under READ COMMITTED a concurrent
            -- claimer's not-yet-committed CLAIMED row is invisible to that count, and the
            -- broadcast wake (jobs_runner_wake -> /api/runners/wake fan-out to the whole pool)
            -- makes N managed runners fire claim within milliseconds -- so without serialization
            -- every claimer snapshots inflight < cap and admits, blowing past the per-org cap.
            --
            -- Admission is serialized PER ORG with a transaction-scoped advisory lock, and the
            -- cap re-verified while holding it. The winning org isn't known until the fairness
            -- SELECT runs, so: (1) pick + row-lock the candidate (FOR UPDATE SKIP LOCKED),
            -- (2) take the org-keyed advisory lock (claim_admission_lock), (3) re-check the cap, (4) claim. A concurrent
            -- same-org claimer blocks at (2) until we COMMIT, at which point our CLAIMED row is
            -- visible to its recount -- so the re-check is authoritative (a plain post-UPDATE
            -- recheck WITHOUT this lock would NOT close the race: the uncommitted row stays
            -- invisible under READ COMMITTED). The key is per-org (hashtext of org_id), so
            -- different orgs never contend the same lock -- no cross-org serialization. Lock
            -- ordering is always candidate-row-lock then org-advisory-lock (single key per claim),
            -- so no deadlock; the xact-scoped lock releases when this one-statement claim commits.
            --
            -- A lapsed org's teardown and read-only jobs pass the cap (managed_cap_admits), and its other
            -- jobs are also held to Hobby's concurrency across every runner (lapsed_claim_verdict).
            v_managed_pool := true;
            SELECT j.id, j.org_id, j.job_type, false INTO v_job_id, v_org, v_type, v_only_here
              FROM public.jobs j
              WHERE j.status = 'QUEUED' AND j.assigned_runner_id IS NULL
                -- Self-managed token clouds: only the customer's self-hosted runner
                -- has the credential. A managed runner must never claim these.
                AND j.requires_self_runner = false
                AND (p_cloud_identity_id IS NULL OR j.cloud_identity_id = p_cloud_identity_id)
                AND (v_providers IS NULL OR j.provider IS NULL OR j.provider = ANY(v_providers))
                -- Never open a state file another job is actively writing (see state_object_busy).
                -- The per-org cap below is a FAIRNESS knob and does not imply this: two jobs on one
                -- (project, environment) are well within any cap, and that is exactly the pair that
                -- corrupts — an apply and the destroy racing it.
                AND NOT public.state_object_busy(j.project_id, j.environment_id, j.id)
                -- Never tear down a Fabric that live tenants are still placed on (see destroy_waits_on_tenants).
                AND NOT public.destroy_waits_on_tenants(j.job_type, j.environment_id)
                -- Leave a job this runner cannot run QUEUED while a live runner in its pool can (see
                -- live_runner_has_capabilities). CASE so the runner scan runs only for a job this runner lacks for.
                -- NULL p_capabilities is a caller that does not know about capabilities — a console pod on the
                -- previous release, mid-rollout or after a rollback. It gets no capability gate at all, exactly as
                -- before #6458, and its own post-claim refusalForRunner is the check. Treating NULL as "none" would
                -- let a stamped capable runner, claiming through such a pod, skip the very job it should take.
                AND CASE WHEN p_capabilities IS NULL OR j.required_capabilities <@ p_capabilities THEN true
                         ELSE NOT public.live_runner_has_capabilities(j.required_capabilities, j.org_id,
                                  j.requires_self_runner, j.cloud_identity_id, j.provider)
                    END
                AND public.managed_cap_admits(j.org_id, j.job_type)
                AND public.lapsed_claim_verdict(j.org_id, j.job_type, v_operator) = 'admit'
              ORDER BY j.priority DESC, public.org_managed_inflight(j.org_id) ASC, j.created_at ASC
              LIMIT 1 FOR UPDATE SKIP LOCKED;
        ELSE
            -- Self/dedicated runner: STRICTLY its own org's jobs; priority then oldest, uncapped
            -- (except a lapsed org, under lapsed_claim_verdict).
            -- The org_id predicate is the cross-tenant guard: without it a self runner
            -- registered with cloud_identity_id omitted and supported_providers unset makes the
            -- cloud_identity/provider filters vacuously true and would claim ANY org's QUEUED job,
            -- leaking that job's decrypted cloud credential to the wrong tenant's runner. A self
            -- runner always has user_id NOT NULL, so runners.org_id backfills (set_org_id trigger)
            -- and is reliably non-null; if it were ever NULL, j.org_id = NULL matches nothing
            -- (fail-closed). Managed runners (org_id NULL, shared pool) must NOT take this branch.
            --
            -- A lapsed org's job the managed pool could run instead is left for it once this runner
            -- refuses it; one only a self runner can run (requires_self_runner) is picked, to be failed
            -- with its reason, since nobody else could ever take it.
            SELECT j.id, j.org_id, j.job_type, j.requires_self_runner INTO v_job_id, v_org, v_type, v_only_here
              FROM public.jobs j
              WHERE j.status = 'QUEUED' AND j.assigned_runner_id IS NULL
                AND (
                  j.org_id = v_runner_org_id
                  OR (
                    v_runner_org_id = v_runner_user_id
                    AND j.user_id = v_runner_user_id
                    AND j.job_type IN ('DEPLOY_RUNNER', 'UPDATE_RUNNER', 'DESTROY_RUNNER')
                  )
                )
                AND (p_cloud_identity_id IS NULL OR j.cloud_identity_id = p_cloud_identity_id)
                AND (v_providers IS NULL OR j.provider IS NULL OR j.provider = ANY(v_providers))
                -- Never open a state file another job is actively writing (see state_object_busy).
                -- Self runners are uncapped per state object, so nothing else here bounds concurrency on one state.
                AND NOT public.state_object_busy(j.project_id, j.environment_id, j.id)
                -- Never tear down a Fabric that live tenants are still placed on (see destroy_waits_on_tenants).
                AND NOT public.destroy_waits_on_tenants(j.job_type, j.environment_id)
                -- Leave a job this runner cannot run QUEUED while a live runner in its pool can (see
                -- live_runner_has_capabilities). CASE so the runner scan runs only for a job this runner lacks for.
                -- NULL p_capabilities is a caller that does not know about capabilities — a console pod on the
                -- previous release, mid-rollout or after a rollback. It gets no capability gate at all, exactly as
                -- before #6458, and its own post-claim refusalForRunner is the check. Treating NULL as "none" would
                -- let a stamped capable runner, claiming through such a pod, skip the very job it should take.
                AND CASE WHEN p_capabilities IS NULL OR j.required_capabilities <@ p_capabilities THEN true
                         ELSE NOT public.live_runner_has_capabilities(j.required_capabilities, j.org_id,
                                  j.requires_self_runner, j.cloud_identity_id, j.provider)
                    END
                AND CASE public.lapsed_claim_verdict(j.org_id, j.job_type, v_operator)
                      WHEN 'admit' THEN true
                      WHEN 'refuse' THEN j.requires_self_runner
                      ELSE false
                    END
              ORDER BY j.priority DESC, j.created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED;
        END IF;
    END IF;

    IF v_job_id IS NULL THEN RETURN; END IF;

    -- Admission. A capped claim — the managed pool's, or any job of a lapsed org but teardown — is
    -- serialized per org (claim_admission_lock) and RE-DECIDED while holding the lock: the pick's
    -- counts were read before it, when a concurrent claimer's uncommitted CLAIMED row was invisible
    -- under READ COMMITTED. Once a same-org claimer commits and releases, this statement's fresh
    -- snapshot sees its row. Lock ordering is always candidate-row-lock then the one org key, so no
    -- deadlock.
    IF v_managed_pool
       OR (NOT public.lapse_teardown_job_type(v_type) AND public.org_gift_lapsed(v_org)) THEN
        PERFORM public.claim_admission_lock(v_org);
        v_verdict := public.lapsed_claim_verdict(v_org, v_type, v_operator);
        IF v_verdict = 'admit' AND v_managed_pool AND NOT public.managed_cap_admits(v_org, v_type) THEN
            v_verdict := 'wait';
        END IF;
        -- Refuse only what nobody else could run; a job the managed pool can take is left for it.
        IF v_verdict = 'refuse' AND NOT v_only_here THEN
            v_verdict := 'wait';
        END IF;
    END IF;
    -- Otherwise the verdict is 'admit': teardown, or an org that is not lapsed.

    IF v_verdict = 'wait' THEN
        -- Filled up, or lapsed, between the pick and the lock: claim nothing. The candidate stays
        -- QUEUED (its row lock releases at commit); the next wake or poll re-offers it.
        RETURN;
    ELSIF v_verdict = 'refuse' THEN
        -- A lapsed org's own runner, past the wind-down, with a job nobody else could run: fail it
        -- with the reason the console shows. The row is returned so the claim route finishes the
        -- failure (recordJobFailed) and hands the runner no job.
        UPDATE public.jobs
        SET status = 'FAILED', error_message = public.lapsed_refusal_reason(v_org),
            completed_at = now(), updated_at = now()
        WHERE id = v_job_id;
    ELSE
        UPDATE public.jobs
        SET status = 'CLAIMED', runner_id = p_runner_id, claimed_at = now(),
            progress_at = now(), updated_at = now()
        WHERE id = v_job_id;
    END IF;
    RETURN QUERY SELECT * FROM public.jobs WHERE id = v_job_id;
END;
$$;

-- Replaced by lapsed_claim_verdict (#8143), which also lets teardown and read-only jobs through.
DROP FUNCTION IF EXISTS public.org_over_lapsed_cap(uuid);

-- Recovers stale in-flight jobs, now with a poison-job cap + a progress-stall path. Two staleness
-- signals, evaluated in ONE atomic UPDATE (so the attempts increment can't race a concurrent claim —
-- claim_next_job only touches QUEUED rows FOR UPDATE SKIP LOCKED, and a plain UPDATE row-locks the
-- CLAIMED/PROCESSING rows it matches; a racing second recovery re-checks the WHERE and no-ops):
--
--   (A) DEAD RUNNER (liveness): claimed > 15 min ago AND the runner isn't heartbeating (no
--       last_heartbeat within 5 min, or no runner). The original behaviour.
--   (B) STALLED-BUT-ALIVE (progress): the runner IS heartbeating (alive within 5 min) but has made
--       no real progress for a long time (progress_at older than the 30-min stall threshold — set at
--       claim, refreshed on every stage transition + log flush). A hung-mid-apply runner that the
--       liveness check can never catch. The threshold is deliberately generous and DISTINCT from the
--       5-min liveness window: a live tofu apply prints "Still creating… [Ns elapsed]" every ~10s, so
--       progress_at refreshes constantly — only genuine multi-minute silence trips (B).
--
-- Each recovery INCREMENTS attempts. Below the cap the job is requeued (QUEUED, runner cleared).
-- At the cap (attempts >= max_attempts) it is failed TERMINAL (FAILED + a clear error_message)
-- instead of requeued forever. The function RETURNS the jobs it failed terminally so the caller
-- (lib/jobs/recovery.ts) can drive each one's environment status through the env-status CAS
-- (deployFailed / destroyFailed / planFailed) — a terminal job must not leave its env stuck.
--
-- NEVER REQUEUE A JOB WHOSE APPLY STARTED (#5162). The runner posts `apply_started_at` into
-- execution_metadata the moment its deploy stage reaches `tofu apply` (runner.go watchApplyStart).
-- Requeueing such a job runs the apply a SECOND time against live infrastructure nobody asked to
-- change again, and the receipt of the apply that really ran is lost — observed on the aws/gcp
-- cli-demo DEPLOYs of grid run 36652642517, where a heartbeat gap requeued a 116-resource apply
-- mid-flight and the runner then applied it again. Staleness does not prove the runner is dead
-- (a network blip or GC pause lapses the heartbeat of a runner still applying), so such a job is
-- instead failed TERMINAL for reconciliation: FAILED, orphan_risk set, and runner_id KEPT, so a
-- runner that was in fact still applying can still land its report: its later metadata/SUCCESS post
-- takes update_job_status's late_report path, which merges the receipt into this row rather than
-- being refused as "not owned". `reason` tells the caller which rule fired.
--
-- A TERMINAL FAIL KEEPS runner_id IN BOTH CASES, AND THE RUNNER MAY STILL BE RUNNING IT (#9468).
-- Rule (B) fires only for a runner that IS heartbeating, so at the cap the runner holding the job is
-- alive by construction. Every terminal fail therefore stamps `recovery_failed_at` (and
-- `recovery_failed_reason`): the heartbeat route returns such a job to the runner that holds it among
-- the jobs it must stop (lib/jobs/runner-stop.ts), so the runner tears it down exactly as it does a
-- cancel; and update_job_status flags orphan_risk when that runner reports an outcome, or that its
-- apply started, after the fail — resources it created then are recorded nowhere else.
--
-- Return type changed INTEGER -> TABLE(...) and again to add `reason`: Postgres can't change a
-- function's return type via CREATE OR REPLACE on an existing DB (error 42P13), so drop the old
-- signature first — same pattern as update_job_status / sweep_offline_runners above. The drop is by
-- argument list (none), so it removes every earlier return shape. IF EXISTS keeps it idempotent.
DROP FUNCTION IF EXISTS public.recover_stale_jobs();
CREATE OR REPLACE FUNCTION public.recover_stale_jobs()
RETURNS TABLE(job_id UUID, job_type public.provision_job_type, environment_id UUID, org_id UUID, project_id UUID, reason TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    RETURN QUERY
    WITH updated AS (
        UPDATE public.jobs j
        SET attempts = j.attempts + 1,
            -- Apply started, or at/over the cap → terminal FAILED; otherwise requeue.
            status = CASE WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                            OR j.attempts + 1 >= j.max_attempts
                          THEN 'FAILED'::public.provision_job_status
                          ELSE 'QUEUED'::public.provision_job_status END,
            -- Requeue clears the claim; a terminal fail keeps runner_id/claimed_at (forensics, and so
            -- the owning runner's late report still lands — see the header).
            runner_id  = CASE WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                                OR j.attempts + 1 >= j.max_attempts THEN j.runner_id  ELSE NULL END,
            claimed_at = CASE WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                                OR j.attempts + 1 >= j.max_attempts THEN j.claimed_at ELSE NULL END,
            started_at = CASE WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                                OR j.attempts + 1 >= j.max_attempts THEN j.started_at ELSE NULL END,
            completed_at = CASE WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                                  OR j.attempts + 1 >= j.max_attempts THEN now() ELSE j.completed_at END,
            error_message = CASE
                WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                THEN 'Lost contact with the runner after the apply had started (its heartbeat lapsed or '
                     || 'it stopped making progress). The job was NOT retried: a retry would run the apply '
                     || 'a second time. The apply may have changed cloud resources; check the environment '
                     || 'and reconcile it before deploying again.'
                WHEN j.attempts + 1 >= j.max_attempts
                THEN 'Job exceeded max attempts (' || j.max_attempts
                     || '): its runner repeatedly died or stalled mid-run. Failed terminally by the '
                     || 'poison-job cap to protect the queue.'
                ELSE j.error_message END,
            execution_metadata = CASE
                WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                THEN j.execution_metadata || jsonb_build_object(
                         'orphan_risk', true,
                         'orphan_risk_reason', 'the runner lost contact after the apply started; cloud '
                             || 'resources may have changed without a recorded outcome and need reconciling',
                         'recovery_refused_requeue_at', now(),
                         'recovery_failed_at', now(),
                         'recovery_failed_reason', 'apply_started')
                WHEN j.attempts + 1 >= j.max_attempts
                THEN COALESCE(j.execution_metadata, '{}'::jsonb) || jsonb_build_object(
                         'recovery_failed_at', now(),
                         'recovery_failed_reason', 'max_attempts')
                ELSE j.execution_metadata END,
            updated_at = now()
        WHERE j.status IN ('CLAIMED', 'PROCESSING')
          AND (
            -- (A) dead-runner liveness
            ( j.claimed_at < now() - INTERVAL '15 minutes'
              AND (j.runner_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM public.runners r
                WHERE r.id = j.runner_id AND r.last_heartbeat > now() - public.runner_liveness_window())) )
            OR
            -- (B) stalled-but-alive: runner heartbeating, but no forward progress for the stall window
            ( j.runner_id IS NOT NULL
              AND j.progress_at IS NOT NULL
              AND j.progress_at < now() - INTERVAL '30 minutes'
              AND EXISTS (
                SELECT 1 FROM public.runners r
                WHERE r.id = j.runner_id AND r.last_heartbeat > now() - public.runner_liveness_window()) )
          )
        -- RETURNING sees the NEW row, so the apply marker is still readable and status is the new one.
        RETURNING j.id, j.job_type, j.environment_id, j.org_id, j.project_id,
                  (j.status = 'FAILED') AS terminal,
                  CASE WHEN j.execution_metadata->>'apply_started_at' IS NOT NULL
                       THEN 'apply_started' ELSE 'max_attempts' END AS reason
    )
    -- Only the terminally-failed jobs need an env-status transition; requeued ones keep their env.
    SELECT u.id, u.job_type, u.environment_id, u.org_id, u.project_id, u.reason
    FROM updated u
    WHERE u.terminal;
END;
$$;

-- Connection verification is server-side + instant now (no CONNECTION_TEST job), so the old
-- stuck-connection-test sweeper is retired. Drop it from any DB that still has it.
DROP FUNCTION IF EXISTS public.fail_unclaimed_connection_tests(INTERVAL, INTERVAL);

-- Garbage-collect never-saved pending identities. initIdentity() seeds one row per
-- connect-sheet open; abandoned flows leave 'pending' rows forever. Deletes only
-- pending rows that aged out and have NO job at all (a never-saved identity has none);
-- never touches testing/failed/connected. jobs.cloud_identity_id is ON DELETE SET NULL.
DROP FUNCTION IF EXISTS public.gc_pending_identities(INTERVAL);
CREATE OR REPLACE FUNCTION public.gc_pending_identities(p_age INTERVAL DEFAULT INTERVAL '24 hours')
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INTEGER;
BEGIN
    DELETE FROM public.cloud_identities ci
    WHERE ci.status = 'pending'
      AND ci.is_verified = false
      AND ci.updated_at < now() - p_age
      AND NOT EXISTS (
        SELECT 1 FROM public.jobs j WHERE j.cloud_identity_id = ci.id
      );
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

-- Drop the pre-traceparent 5-arg signature so adding the optional p_traceparent
-- param (a new 6-arg overload) doesn't leave an ambiguous stale function behind.
DROP FUNCTION IF EXISTS public.insert_job_log(UUID, TEXT, UUID, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.insert_job_log(
    p_runner_id UUID, p_runner_token_hash TEXT, p_job_id UUID, p_log_chunk TEXT,
    p_stream_type TEXT DEFAULT 'STDOUT', p_traceparent TEXT DEFAULT NULL
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_log_id BIGINT;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.runners WHERE id = p_runner_id AND token_hash = p_runner_token_hash) THEN
        RAISE EXCEPTION 'Unauthorized runner';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = p_job_id AND runner_id = p_runner_id) THEN
        RAISE EXCEPTION 'Job not owned by this runner';
    END IF;
    -- Carry the trace on the log line. Fall back to the job's own traceparent when the
    -- runner didn't supply one, so a log always correlates to its trace.
    INSERT INTO public.job_logs (job_id, log_chunk, stream_type, traceparent)
    VALUES (p_job_id, p_log_chunk, p_stream_type::public.log_stream_type,
            COALESCE(p_traceparent, (SELECT traceparent FROM public.jobs WHERE id = p_job_id)))
    RETURNING id INTO v_log_id;
    -- Notify SSE listeners (one LISTEN conn per app instance fans out). IDs only
    -- (8 KB payload cap); the stream route fetches rows since its last seen id.
    PERFORM pg_notify('job_logs', json_build_object('jobId', p_job_id, 'logId', v_log_id)::text);
    -- Progress heartbeat: a log flush is real forward progress. Stamp progress_at so the
    -- stalled-but-alive detector resets — but THROTTLE the write to ≤ once/minute per job so a
    -- chatty apply (log chunks every ~1s) doesn't bloat the jobs row. Minute granularity is ample
    -- against the 30-min stall threshold.
    UPDATE public.jobs
    SET progress_at = now()
    WHERE id = p_job_id
      AND (progress_at IS NULL OR progress_at < now() - INTERVAL '55 seconds');
END;
$$;

-- Return type changed VOID -> BOOLEAN (terminal-state guard). Postgres can't change a function's
-- return type via CREATE OR REPLACE (error 42P13), so drop the old signature first on an existing
-- DB — same as insert_job_log above. IF EXISTS keeps it idempotent on a fresh DB.
DROP FUNCTION IF EXISTS public.update_job_status(UUID, TEXT, UUID, TEXT, TEXT, JSONB);
CREATE OR REPLACE FUNCTION public.update_job_status(
    p_runner_id UUID, p_runner_token_hash TEXT, p_job_id UUID, p_status TEXT,
    p_error_message TEXT DEFAULT NULL, p_execution_metadata JSONB DEFAULT NULL
) RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_status public.provision_job_status; v_recovery_failed BOOLEAN;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.runners WHERE id = p_runner_id AND token_hash = p_runner_token_hash) THEN
        RAISE EXCEPTION 'Unauthorized runner';
    END IF;
    -- Terminal-state guard: never CHANGE an already-terminal status to a DIFFERENT one. This makes a
    -- CANCELLED job STICK — if the console cancelled it (cancelJob) but the pg_notify cancel didn't
    -- reach the runner (wake SSE down) and it ran to completion, the runner's late SUCCESS/FAILED must
    -- NOT revert CANCELLED. A SAME-status re-post IS allowed, so the runner's second CANCELLED post
    -- (which cancelJob's flip precedes) still merges its orphan_risk metadata. Returns whether a row
    -- moved: FALSE = the update was a no-op on an already-terminal job, so the caller must skip the
    -- terminal side-effects (billing / success alert / env→ACTIVE) for that stale callback.
    UPDATE public.jobs
    SET status = p_status::public.provision_job_status,
        error_message = COALESCE(p_error_message, error_message),
        execution_metadata = CASE WHEN p_execution_metadata IS NOT NULL
            THEN COALESCE(execution_metadata, '{}'::jsonb) || p_execution_metadata ELSE execution_metadata END,
        started_at = CASE WHEN p_status = 'PROCESSING' AND started_at IS NULL THEN now() ELSE started_at END,
        -- Progress heartbeat: a status post to PROCESSING is a stage transition = real forward
        -- progress. Stamp progress_at so the stalled-but-alive detector (recover_stale_jobs) resets.
        progress_at = CASE WHEN p_status = 'PROCESSING' THEN now() ELSE progress_at END,
        completed_at = CASE WHEN p_status IN ('SUCCESS', 'FAILED', 'CANCELLED') THEN now() ELSE completed_at END,
        updated_at = now()
    WHERE id = p_job_id AND runner_id = p_runner_id
      AND (status NOT IN ('SUCCESS', 'FAILED', 'CANCELLED')
           -- A same-status re-post, except into a job recovery FAILED (#9468): the runner did not write
           -- that FAILED, so its own FAILED is a late report of a run the console had given up, not a
           -- re-post. It takes the late_report branch below, which keeps recovery's error_message and
           -- flags the orphan risk, instead of overwriting the row and re-running the failure effects.
           OR (status = p_status::public.provision_job_status
               AND execution_metadata->>'recovery_failed_at' IS NULL));
    IF FOUND THEN RETURN true; END IF;
    -- Not applied. Distinguish a benign already-terminal job (owned by this runner, the guard blocked
    -- a status CHANGE) from a genuine ownership/existence error. The former returns false (the caller
    -- skips side-effects; the runner learns the job is terminal on its next heartbeat); only the
    -- latter raises.
    SELECT status, (execution_metadata->>'recovery_failed_at') IS NOT NULL
      INTO v_status, v_recovery_failed
      FROM public.jobs WHERE id = p_job_id AND runner_id = p_runner_id;
    IF v_status IS NOT NULL THEN
        -- The status CHANGE is rightly refused (CANCELLED must stick) — but the runner's REPORT must not
        -- die with it. The guard rejects the whole UPDATE row, execution_metadata INCLUDED: a runner that
        -- never received the cancel and ran the apply out posts SUCCESS/FAILED (a DIFFERENT status), and
        -- its entire account of what it built was silently discarded. Observed for real: a cancelled apply
        -- left execution_metadata NULL, so orphan_risk could never land — and a control-plane server it
        -- had already created billed on, unseen, outside tofu state. Record it out-of-band instead.
        --
        -- CANCELLED + the runner reporting a terminal outcome anyway IS the orphan signature, and the one
        -- the control plane can always see: the runner's own orphan_risk flag only fires when it RECEIVED
        -- the cancel, which in the real incident it never did. Flag it here, where the contradiction is
        -- knowable — cloud resources may exist that no state file and no cluster row records.
        --
        -- The same contradiction, from the other side (#9468): a job recover_stale_jobs FAILED keeps its
        -- runner_id, and the runner holding it may be alive (the stalled-but-alive rule fires only for a
        -- heartbeating one). A runner that then reports an outcome, or that its apply started, ran the
        -- job after the console gave it up and moved its environment to FAILED: whatever it created is
        -- recorded nowhere else. `recovery_failed_at` is the marker recover_stale_jobs stamps on such a
        -- fail. The same holds for an apply that starts after a cancel.
        --
        -- Side-effects stay skipped (the caller keys those off the FALSE return) and the DB status stays
        -- authoritative. Only the evidence survives.
        UPDATE public.jobs
        SET execution_metadata = COALESCE(execution_metadata, '{}'::jsonb)
                || COALESCE(p_execution_metadata, '{}'::jsonb)
                || jsonb_build_object('late_report', jsonb_build_object(
                       'status', p_status,
                       'error_message', p_error_message,
                       'reported_at', now()
                   ))
                || CASE
                     WHEN v_status = 'CANCELLED' AND p_status IN ('SUCCESS', 'FAILED')
                     THEN jsonb_build_object('orphan_risk', true, 'orphan_reason', 'ran_to_completion_after_cancel')
                     WHEN v_status = 'FAILED' AND v_recovery_failed AND p_status IN ('SUCCESS', 'FAILED')
                     THEN jsonb_build_object('orphan_risk', true, 'orphan_reason', 'ran_to_completion_after_recovery_failed')
                     WHEN v_status = 'CANCELLED' AND p_execution_metadata ? 'apply_started_at'
                     THEN jsonb_build_object('orphan_risk', true, 'orphan_reason', 'apply_started_after_cancel')
                     WHEN v_status = 'FAILED' AND v_recovery_failed AND p_execution_metadata ? 'apply_started_at'
                     THEN jsonb_build_object('orphan_risk', true, 'orphan_reason', 'apply_started_after_recovery_failed')
                     ELSE '{}'::jsonb
                   END,
            updated_at = now()
        WHERE id = p_job_id AND runner_id = p_runner_id;
        RETURN false;
    END IF;
    -- A distinct SQLSTATE so the status route can answer 409 (not a generic 500) and the runner can
    -- tell "this job was taken from you" apart from a transient failure (#5162). AL409 is a
    -- project-defined code; nothing else raises it.
    RAISE EXCEPTION 'Job not found or not owned by this runner' USING ERRCODE = 'AL409';
END;
$$;

-- p_capabilities (#6458): what the runner advertised in X-Runner-Capabilities on this heartbeat,
-- stamped on runners.capabilities (NULL keeps the last stamp). The 4-argument form is dropped first so
-- the defaulted fifth argument leaves no ambiguous overload behind.
DROP FUNCTION IF EXISTS public.runner_heartbeat(UUID, TEXT, TEXT, public.cloud_provider[]);
CREATE OR REPLACE FUNCTION public.runner_heartbeat(
    p_runner_id UUID, p_runner_token_hash TEXT, p_version TEXT DEFAULT NULL,
    p_providers public.cloud_provider[] DEFAULT NULL, p_capabilities TEXT[] DEFAULT NULL
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_release_id UUID;
BEGIN
    IF p_version IS NOT NULL THEN
        SELECT id INTO v_release_id FROM public.runner_releases WHERE version = p_version;
    END IF;
    -- supported_providers is image-driven: keep it in sync with what the runner
    -- reports (NULL = unset = claims any provider).
    -- A DRAINING runner stays DRAINING (#6233), exactly as runner_present and claim_next_job
    -- leave it: a heartbeat proves liveness, not that the drain was called off. Writing ONLINE
    -- here made a draining runner flap DRAINING → ONLINE → DRAINING, and every flap is a status
    -- change the runners change trigger reports. Only the drain completing (the sweep or
    -- runner_lost → OFFLINE) moves it out; the next heartbeat then brings it back ONLINE.
    UPDATE public.runners
    SET last_heartbeat = now(),
        status = CASE WHEN status = 'DRAINING' THEN status ELSE 'ONLINE'::public.runner_status END,
        version = COALESCE(p_version, version), release_id = COALESCE(v_release_id, release_id),
        supported_providers = COALESCE(p_providers, supported_providers),
        capabilities = COALESCE(p_capabilities, capabilities)
    WHERE id = p_runner_id AND token_hash = p_runner_token_hash;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unauthorized runner'; END IF;
    PERFORM public.open_runner_session(p_runner_id);
END;
$$;

-- set_default_runner: owner AND org passed as parameters (no implicit session lookup). A default is
-- chosen within one org — the addressed org, or the personal workspace (org = the user's id): only a
-- runner of that org created by that user can be flagged, and only that user's default in that org
-- is cleared. A default the user holds in another org is untouched (idx_runners_one_default_per_user_org
-- is per user per org). The two-argument form is dropped so no caller can reach the unscoped one.
DROP FUNCTION IF EXISTS public.set_default_runner(UUID, UUID);
CREATE OR REPLACE FUNCTION public.set_default_runner(
    p_user_id UUID, p_org_id UUID, p_runner_id UUID DEFAULT NULL
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    UPDATE public.runners SET is_default = false
     WHERE user_id = p_user_id AND org_id = p_org_id AND is_default = true;
    IF p_runner_id IS NOT NULL THEN
        UPDATE public.runners SET is_default = true
         WHERE id = p_runner_id AND user_id = p_user_id AND org_id = p_org_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Runner not found in this organization'; END IF;
    END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.set_default_runner(UUID, UUID, UUID) TO alethia_app;

-- ── Runner model backfill (legacy `mode` → operator/provisioning) + the
-- data-dependent CHECK constraints. Runs here, after the schema migration adds the
-- columns (operator defaulted to 'self' for all existing rows) and before the
-- constraints are added, so the invariants hold by the time they are enforced.
-- Idempotent: the operator/provisioning UPDATEs are guarded and the constraints
-- are added only if absent. The `mode` column is retained nullable for this
-- window; a later migration drops it. ──
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'runners' AND column_name = 'mode'
  ) THEN
    -- operator: cloud-hosted → managed; self-hosted → self.
    UPDATE public.runners
      SET operator = 'managed'::public.runner_operator
      WHERE mode = 'cloud-hosted' AND operator <> 'managed';
    UPDATE public.runners
      SET operator = 'self'::public.runner_operator
      WHERE mode = 'self-hosted' AND operator <> 'self';
    -- provisioning: legacy self runners with a completed cloud deploy (cloud
    -- identity + deploy_config in metadata) → deployed; otherwise registered.
    -- Managed runners keep NULL.
    UPDATE public.runners
      SET provisioning = CASE
        WHEN cloud_identity_id IS NOT NULL
             AND (metadata -> 'deploy_config') IS NOT NULL
             AND (metadata -> 'deploy_config') <> 'null'::jsonb
          THEN 'deployed'::public.runner_provisioning
        ELSE 'registered'::public.runner_provisioning
      END
      WHERE mode = 'self-hosted' AND provisioning IS NULL;
  END IF;
END $$;

DO $$ BEGIN
  -- managed ⇔ platform-owned (no user).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'runners_operator_owner_ck') THEN
    ALTER TABLE public.runners ADD CONSTRAINT runners_operator_owner_ck
      CHECK ((operator = 'managed') = (user_id IS NULL));
  END IF;
  -- provisioning is set iff self-operated.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'runners_provisioning_ck') THEN
    ALTER TABLE public.runners ADD CONSTRAINT runners_provisioning_ck
      CHECK ((operator = 'self') = (provisioning IS NOT NULL));
  END IF;
END $$;

-- ── Runner usage metering. Managed runners are billed by provisioned hours, so
-- each ONLINE→OFFLINE interval is recorded as a session row. open_runner_session
-- is called from the ONLINE write paths (claim_next_job, runner_heartbeat);
-- sweep_offline_runners is the close hook (and the only OFFLINE transition). ──
CREATE OR REPLACE FUNCTION public.open_runner_session(p_runner_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- Meter managed runners only; open at most one session per runner. The
  -- NOT EXISTS guard (backed by idx_usage_one_open_per_runner) makes re-entrant
  -- claims/heartbeats idempotent.
  INSERT INTO public.runner_usage_sessions (runner_id, operator, org_id, started_at)
  SELECT r.id, r.operator, r.org_id, now()
  FROM public.runners r
  WHERE r.id = p_runner_id AND r.operator = 'managed'
    AND NOT EXISTS (
      SELECT 1 FROM public.runner_usage_sessions s
      WHERE s.runner_id = r.id AND s.ended_at IS NULL);
END;
$$;

-- ── Connection-based presence (instant liveness). The runner holds a persistent SSE
-- wake connection; the route calls runner_present on connect + each ping (refreshing
-- the last_heartbeat lease), and runner_lost the instant the connection drops
-- (req.signal abort). This replaces slow heartbeat-stale polling as the liveness path.
-- A DRAINING runner stays DRAINING (it's being retired) — presence only refreshes the lease. ──
CREATE OR REPLACE FUNCTION public.runner_present(p_runner_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.runners
  SET last_heartbeat = now(),
      status = CASE WHEN status = 'DRAINING' THEN status ELSE 'ONLINE'::public.runner_status END
  WHERE id = p_runner_id;
  PERFORM public.open_runner_session(p_runner_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.runner_lost(p_runner_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- Mark gone + close the usage session at the last proof-of-life, and wake the
  -- controller so it replaces the lost capacity without waiting for the next tick.
  WITH closed AS (
    UPDATE public.runners SET status = 'OFFLINE'::public.runner_status
    WHERE id = p_runner_id AND status <> 'OFFLINE'
    RETURNING id, last_heartbeat
  )
  UPDATE public.runner_usage_sessions s
  SET ended_at = COALESCE(c.last_heartbeat, s.started_at),
      duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(c.last_heartbeat, s.started_at) - s.started_at)))::bigint
  FROM closed c WHERE s.runner_id = c.id AND s.ended_at IS NULL;
  PERFORM pg_notify('runner_lost', p_runner_id::text);
END;
$$;

-- Flips stale ONLINE **or DRAINING** runners to OFFLINE (mirrors recover_stale_jobs's
-- 5-min window) and closes their open session at last_heartbeat (last proof-of-life),
-- so the staleness grace window is not billed. RETURNS the flipped runners so the caller
-- can emit `system.runner.offline` alerts (lib/jobs/recovery.ts) — the state change is the
-- durable signal; emit is best-effort.
--
-- Why DRAINING is swept too: the fleet controller sets a managed runner DRAINING to retire
-- it (version roll / scale-down). A live drainer keeps its SSE wake connection, so
-- runner_present refreshes last_heartbeat every ~10s AND preserves DRAINING — a fresh
-- heartbeat therefore means "still alive, don't reap" and the `last_heartbeat < now() - 45s`
-- guard skips it. But if the VM dies HARD (power loss / hard partition) there is no clean
-- SSE abort, so runner_lost never fires; the runner is stranded DRAINING with a stale
-- heartbeat and — because the old predicate only matched ONLINE — its open
-- runner_usage_sessions row was never closed, billing the managed runner FOREVER. Including
-- DRAINING in the stale predicate closes that session at last_heartbeat exactly like the
-- ONLINE path (audit #21). The 45s stale window is identical: a draining runner heartbeats
-- while alive, so 45s of silence = dead regardless of ONLINE vs DRAINING.
-- DROP first: the return type changed (INTEGER → TABLE), which CREATE OR REPLACE can't do.
DROP FUNCTION IF EXISTS public.sweep_offline_runners();
CREATE OR REPLACE FUNCTION public.sweep_offline_runners()
RETURNS TABLE(runner_id uuid, org_id uuid, runner_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
-- The OUT param `org_id` shares a name with the runners column; prefer the column.
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH stale AS (
    UPDATE public.runners
    SET status = 'OFFLINE'::public.runner_status
    WHERE status IN ('ONLINE', 'DRAINING')
      -- Tightened lease: the SSE wake connection refreshes last_heartbeat every ~10s
      -- via runner_present (which preserves DRAINING), so a 45s gap means the connection
      -- is genuinely gone (hard partition) whether the runner was ONLINE or DRAINING.
      -- Clean drops are caught instantly by runner_lost.
      AND (last_heartbeat IS NULL OR last_heartbeat < now() - INTERVAL '45 seconds')
    RETURNING id, org_id, name, last_heartbeat
  ),
  closed AS (
    UPDATE public.runner_usage_sessions s
    SET ended_at = COALESCE(st.last_heartbeat, s.started_at),
        duration_seconds = GREATEST(
          0,
          EXTRACT(EPOCH FROM (COALESCE(st.last_heartbeat, s.started_at) - s.started_at))
        )::bigint
    FROM stale st
    WHERE s.runner_id = st.id AND s.ended_at IS NULL
    RETURNING s.id
  )
  SELECT st.id, st.org_id, st.name FROM stale st;
END;
$$;

-- ── Environment-scoping backfill ───────────────────────────────────────────────────
-- Component config became environment-scoped (environment_id added to every project_* table).
-- Attach any pre-existing rows (created when config was project-level) to their project's
-- DEFAULT environment. Idempotent: only rows whose environment_id is still NULL are touched, so
-- this is safe to re-run on every migrate.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY[
    'project_network', 'project_cluster', 'project_dns', 'project_observability',
    'project_repositories', 'project_databases', 'project_caches', 'project_queues',
    'project_topics', 'project_nosql_tables', 'project_container_registries',
    'project_secrets', 'project_storage_buckets', 'project_git_credentials'
  ]) LOOP
    EXECUTE format(
      'UPDATE public.%I c SET environment_id = e.id
         FROM public.project_environments e
        WHERE e.project_id = c.project_id AND e.is_default
          AND c.environment_id IS NULL', tbl);
  END LOOP;
END $$;

-- ── Fabric backfill (decoupled env-model, #836) ──────────────────────────────────────
-- Environment is now a delivery target PLACED onto a Fabric (the infra unit). Existing rows
-- predate the split: env = its own cluster. Map each to the `dedicated` placement (the column
-- default) by creating a 1:1 Fabric per environment and linking the env + its cluster to it —
-- byte-behaviour preserved. Idempotent: only envs whose fabric_id is still NULL are touched.
DO $$
BEGIN
  -- One Fabric per existing environment (name/region/status/tenancy carried from the env).
  WITH new_fabrics AS (
    INSERT INTO public.project_fabrics (project_id, user_id, org_id, name, region, status)
    SELECT e.project_id, e.user_id, e.org_id, e.name, e.region, e.status
      FROM public.project_environments e
     WHERE e.fabric_id IS NULL
    RETURNING id, project_id, name
  )
  UPDATE public.project_environments e
     SET fabric_id = f.id
    FROM new_fabrics f
   WHERE e.project_id = f.project_id AND e.name = f.name AND e.fabric_id IS NULL;

  -- Link each existing cluster to the Fabric created for its environment.
  UPDATE public.project_cluster c
     SET fabric_id = e.fabric_id
    FROM public.project_environments e
   WHERE c.environment_id = e.id
     AND c.fabric_id IS NULL
     AND e.fabric_id IS NOT NULL;
END $$;

-- ── BYO-IaC attach point → Fabric backfill (decoupled env-model, #839) ────────────────
-- BYO-IaC (customer OpenTofu) now attaches at the Fabric, not the Environment: the single-stack
-- ceiling is UNIQUE(project_id, fabric_id). Existing rows are env-keyed; map each onto the Fabric
-- of its attaching environment (every env has one from the #836 backfill above, so this must run
-- AFTER it). Idempotent: only sources whose fabric_id is still NULL are touched.
UPDATE public.project_iac_sources s
   SET fabric_id = e.fabric_id
  FROM public.project_environments e
 WHERE s.environment_id = e.id
   AND s.fabric_id IS NULL
   AND e.fabric_id IS NOT NULL;

-- ── project_full: RETIRED. This denormalized, default-env-only read model (a hand-maintained
-- view + parallel TS type that had to be kept in sync by hand) served only the CLI `project get`.
-- It was replaced by the TS read layer — lib/queries/cli-config.ts `getCliConfig` → the shared
-- `readEnvComponents` — which is env-aware, type-safe, and has no view/type to drift. Dropped here
-- (programmables runs every migrate) so existing databases clean up; fresh databases never create it.
DROP VIEW IF EXISTS public.project_full;

-- ── org_id coarse-tenancy backfill + trigger. Community: org_id = user_id (the
-- user's personal org); the ee/ Teams build assigns real organization ids. The
-- trigger keeps org_id populated without any insert call-site changes.
--
-- Resolution order (most authoritative first): an explicit stamp on the row wins;
-- otherwise the active tenancy from the withScope() session GUC (app.current_org);
-- otherwise the creator's personal org (user_id). The GUC fallback means a row
-- written under withActorScope()/withScope({orgId}) self-stamps the *real* active
-- org even when the call-site forgot to pass org_id — the fix for the mis-stamped
-- org data that made org-scoped reads (usage, clusters) return empty for Teams orgs.
-- current_setting(...,true) returns NULL when the GUC is unset (service-role paths,
-- which BYPASSRLS and never call withScope) → falls through to user_id = today's
-- behavior, so community and service inserts are byte-identical. ──
CREATE OR REPLACE FUNCTION public.set_org_id()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.org_id IS NULL THEN
    NEW.org_id = coalesce(
      nullif(current_setting('app.current_org', true), '')::uuid,
      NEW.user_id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- jobs carry a project_id, and a job ALWAYS belongs to the org that owns its project. That is a
-- CONSTRAINT here, not a default: on every INSERT, and on every UPDATE that names project_id or
-- org_id, a project-bearing job either takes its project's org (org_id left NULL) or must already
-- carry it — an explicit org_id that disagrees with the project's raises (23514), so no enqueue path
-- can file a job under an org other than its project's. projects.org_id is the authoritative source;
-- jobs.org_id is a denormalized copy kept equal to it by this trigger. project_id NULL (runner/scan
-- jobs) keeps the explicit org, else the session org, else the author's personal org.
--
-- DEFINER RIGHTS, for the reason derive_component_org_id gives below: the lookup must see the one
-- project row the FK names whatever the writer's RLS scope, or "the caller cannot see this project"
-- would read as "this project has no org" and the check could not tell a mismatch from an invisible
-- parent. It widens only what the CHECK can see: the value lands on the caller's own row, and the
-- jobs `owner_all` WITH CHECK then refuses an app-role write whose derived org is outside the
-- addressed organization. `row_security = off` and a pinned `search_path`, as there.
CREATE OR REPLACE FUNCTION public.set_org_id_from_project()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE project_org UUID;
BEGIN
  IF NEW.project_id IS NOT NULL THEN
    SELECT p.org_id INTO project_org FROM public.projects p WHERE p.id = NEW.project_id;
    IF NEW.org_id IS NULL THEN
      NEW.org_id := project_org;
    ELSIF project_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM project_org THEN
      -- The text carries no value read here: project_org is read with definer rights.
      RAISE EXCEPTION 'jobs.org_id does not match the org of its project'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.org_id IS NULL THEN
    NEW.org_id = coalesce(
      nullif(current_setting('app.current_org', true), '')::uuid,
      NEW.user_id);
  END IF;
  RETURN NEW;
END;
$$;

-- Non-project-bearing tables use the generic session/personal resolver.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['projects','cloud_identities', 'connector_credentials', 'runners', 'support_cases', 'thread_widgets', 'agent_artifacts', 'agent_context', 'agent_message_feedback', 'org_signing_key']) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_set_org_id ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_set_org_id BEFORE INSERT ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.set_org_id()', tbl);
    EXECUTE format(
      'UPDATE public.%I SET org_id = user_id WHERE org_id IS NULL AND user_id IS NOT NULL', tbl);
  END LOOP;
END $$;

-- jobs: parent-derived org_id (the drift-proof path above).
DROP TRIGGER IF EXISTS jobs_set_org_id ON public.jobs;
CREATE TRIGGER jobs_set_org_id BEFORE INSERT OR UPDATE OF project_id, org_id ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_org_id_from_project();

-- A project-bearing job with no org_id takes its project's org (history from before the trigger).
-- Idempotent: matches nothing once every such row has an org.
UPDATE public.jobs j
   SET org_id = p.org_id
  FROM public.projects p
 WHERE j.project_id = p.id
   AND j.org_id IS NULL
   AND p.org_id IS NOT NULL;

-- A project-bearing job whose org_id disagrees with its project's takes the project's org: the
-- project's org is the job's owner. The trigger above makes the shape impossible to write, so this
-- only realigns history (a restore, a replica-mode load, rows written before the trigger), and it
-- says how many it moved — a count, never ids — without ever failing the migrate. Idempotent:
-- matches nothing once every row agrees.
DO $$
DECLARE n BIGINT;
BEGIN
  UPDATE public.jobs j
     SET org_id = p.org_id
    FROM public.projects p
   WHERE j.project_id = p.id
     AND p.org_id IS NOT NULL
     AND j.org_id IS DISTINCT FROM p.org_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE NOTICE 'jobs realigned to their project''s org: %', n;
  END IF;
END $$;

-- A job with no project and no org_id (history from before the jobs_set_org_id trigger) goes to its
-- author's personal org — the same fallback the trigger applies on insert when neither a project
-- nor a session org is there to name one. The jobs `owner_all` policy below is bounded on org_id
-- alone, so a row left NULL would be visible from no scope at all. Idempotent: matches nothing once
-- every row has an org.
UPDATE public.jobs
   SET org_id = user_id
 WHERE org_id IS NULL;

-- A project's scan carries its project in `jobs.project_id` (#6121). A scan enqueued before that
-- carried it only in its snapshot (`config_snapshot.project_id`), so job visibility — which reads the
-- column (lib/jobs/visibility.ts) — had to fall back to the snapshot for it. This writes the column
-- for those rows. Only where the snapshot's project is in the SAME org as the job: the
-- jobs_set_org_id trigger above refuses a project of another org, and a row whose snapshot names one
-- is left as it is (the visibility predicate still reads its snapshot) and only counted.
-- Idempotent: matches nothing once every such row has its column.
DO $$
DECLARE moved BIGINT; left_alone BIGINT;
BEGIN
  UPDATE public.jobs j
     SET project_id = p.id
    FROM public.projects p
   WHERE j.job_type IN ('IAC_SCAN', 'CHART_SCAN')
     AND j.project_id IS NULL
     AND j.config_snapshot->>'project_id' = p.id::text
     AND p.org_id IS NOT DISTINCT FROM j.org_id;
  GET DIAGNOSTICS moved = ROW_COUNT;
  SELECT count(*) INTO left_alone
    FROM public.jobs j
   WHERE j.job_type IN ('IAC_SCAN', 'CHART_SCAN')
     AND j.project_id IS NULL;
  IF moved > 0 OR left_alone > 0 THEN
    RAISE NOTICE 'scan jobs given their project: %, left with the project in the snapshot only: %', moved, left_alone;
  END IF;
END $$;

-- ── The project component family: a tenant column the database owns (#4116) ─────────────────────
--
-- Every project-bearing table in lib/db/schema/project-components.ts carries `org_id`, a copy of its
-- project's `projects.org_id`. Before #4116 none of them did (only project_changes had the column,
-- and nothing wrote it), so every reader had to reach `project_id → projects.org_id` itself, and a
-- reader that forgot got a query that worked and returned every tenant's rows.
--
-- A denormalized tenant column that can drift is worse than none, so this goes one step further than
-- `jobs_set_org_id` above. That trigger fills org_id only when the caller left it NULL, and falls back
-- to the session and then to user_id. Neither is acceptable here:
--
--   * An explicit stamp does NOT win. The trigger OVERWRITES org_id from the parent on every INSERT
--     and on every UPDATE that names project_id or org_id, so a caller can neither forget it nor set
--     it to anything but the parent's value.
--   * There is no fallback. A component row belongs to its project's org or to nothing; if the parent
--     yields no org the write RAISES (23502, the class a NOT NULL column would raise) rather than
--     inventing one from session state.
--
-- DEFINER RIGHTS, AND WHY THEY ARE SAFE. `jobs_set_org_id` reads `projects` as the caller, and its
-- comment says why that is enough there: an invisible project yields NULL and the session fallback
-- takes over. Here there is no fallback, so an invoker-rights read would turn "project not visible to
-- this RLS scope" into this function's "cannot derive … does not exist" — a false statement about a
-- project that does exist. With definer rights the lookup always sees the one row the FK already
-- names, and returns only its org; the derivation does not depend on which scope the writer used.
-- It widens what the DERIVATION can see, never what a caller can read or write: the value lands on
-- the caller's own row, and EVERY table of the family then answers to the owner_all policy below
-- (that loop reads project_component_tables() itself, and tests/integration/component-org-id.test.ts
-- asserts each family table has RLS enabled and that policy — so a new component table cannot get
-- this trigger without it). The trigger runs BEFORE the policy's WITH CHECK, so a write naming
-- another tenant's project arrives there carrying that tenant's org and is refused as a
-- row-level-security violation; the INSERT … RETURNING org_id that would otherwise hand the caller
-- another tenant's org id never returns a row. The test drives that refusal on all four tables that
-- had no policy until #4848 (project_addons, project_services, project_source_repos,
-- project_iac_sources).
-- `SET row_security = off` is the belt, as for project_environments_require_one_default below: a
-- no-op for the owning migration role, a loud error instead of silent filtering for any role that
-- IS subject to RLS. `search_path` is pinned because a SECURITY DEFINER function must not resolve
-- names through the caller's path.
--
-- Migration 0153 installs an identical copy of this function and its triggers in the same
-- transaction that adds the CHECKs, so no instant exists at which NULL is refused and nothing fills
-- it. From then on THIS file owns them; it re-creates both on every migrate.
CREATE OR REPLACE FUNCTION public.derive_component_org_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  NEW.org_id := (SELECT p.org_id FROM public.projects p WHERE p.id = NEW.project_id);
  IF NEW.org_id IS NULL THEN
    RAISE EXCEPTION 'cannot derive %.org_id: project % does not exist or has no org',
      TG_TABLE_NAME, NEW.project_id
      USING ERRCODE = 'not_null_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- The family, stated ONCE: the trigger loop, the backfill, the propagation and the RLS loop below all
-- read this.
-- tests/integration/component-org-id.test.ts compares it against the drizzle schema — every table
-- in project-components.ts with a `project_id` column must be here and nothing else may be — so a
-- new component table that forgets to join the family fails that suite instead of shipping without
-- a tenant column.
CREATE OR REPLACE FUNCTION public.project_component_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ARRAY[
    'project_addons', 'project_caches', 'project_changes', 'project_chart_workloads',
    'project_cluster', 'project_container_registries', 'project_databases', 'project_dns',
    'project_git_credentials', 'project_helm_registries', 'project_iac_sources', 'project_network',
    'project_nosql_tables', 'project_observability', 'project_queues', 'project_repositories',
    'project_secrets', 'project_services', 'project_source_repos', 'project_storage_buckets',
    'project_topics'
  ]::text[];
$$;

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY public.project_component_tables() LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_set_org_id ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_set_org_id BEFORE INSERT OR UPDATE OF project_id, org_id ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.derive_component_org_id()', tbl);
    -- Idempotent + self-healing, like the jobs backfill above: after 0153 and with the trigger in
    -- place it matches nothing. It is here so that a row which somehow disagrees with its project
    -- (a restore, a replica-mode load that skipped triggers) is corrected on the next migrate.
    EXECUTE format(
      'UPDATE public.%I c SET org_id = p.org_id
         FROM public.projects p
        WHERE p.id = c.project_id AND c.org_id IS DISTINCT FROM p.org_id', tbl);
  END LOOP;
END $$;

-- ── The `clusters` topic (#6122): the real-time bus's producer for project_cluster. ────────────────
-- Same contract as the jobs triggers near the top of this file (emit_change): identifiers only, and an
-- UPDATE fires only when a column the clusters grid renders CHANGED. The row has org_id (derived from
-- its project, above) and project_id but no user_id: its RLS owner arm is the PROJECT's owner, so the
-- notice routes on the org arm only, filtered on the project's `view` (lib/realtime/routing.ts).
-- Not listed: provider_outputs, node sizing, estimated_monthly_cost, fabric_id, org_id (a derived
-- copy), created_at, updated_at. A deploy's writeback re-SETs cluster_name/endpoint/argocd_url to the
-- values they already hold on every successful run; IS DISTINCT FROM keeps that silent.
-- The trigger names are this topic's own, so the component family's per-table triggers (named
-- <table>_notify_change_*) can never replace them.
CREATE OR REPLACE FUNCTION public.notify_cluster_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('clusters', OLD.id, OLD.org_id, NULL, OLD.project_id);
  ELSE
    PERFORM public.emit_change('clusters', NEW.id, NEW.org_id, NULL, NEW.project_id);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS project_cluster_notify_clusters_upd ON public.project_cluster;
CREATE TRIGGER project_cluster_notify_clusters_upd
  AFTER UPDATE ON public.project_cluster
  FOR EACH ROW WHEN (
    (OLD.status, OLD.status_message, OLD.cluster_name, OLD.cluster_endpoint, OLD.cluster_version,
     OLD.argocd_url, OLD.environment_id, OLD.project_id, OLD.cloud_identity_id, OLD.region)
    IS DISTINCT FROM
    (NEW.status, NEW.status_message, NEW.cluster_name, NEW.cluster_endpoint, NEW.cluster_version,
     NEW.argocd_url, NEW.environment_id, NEW.project_id, NEW.cloud_identity_id, NEW.region)
  )
  EXECUTE FUNCTION public.notify_cluster_change();

DROP TRIGGER IF EXISTS project_cluster_notify_clusters_insdel ON public.project_cluster;
CREATE TRIGGER project_cluster_notify_clusters_insdel
  AFTER INSERT OR DELETE ON public.project_cluster
  FOR EACH ROW EXECUTE FUNCTION public.notify_cluster_change();

-- ── Deploy-stamp backfill (#6122). "A cluster under management" (lib/queries/usage-counts.ts) reads
-- project_environments.last_deployed_at. An environment whose successful DEPLOY predates the code that
-- stamps it has a NULL stamp over a running cluster, so it would drop out of the clusters list and the
-- Usage count. This stamps such an environment with its latest successful DEPLOY's completion time.
--
-- Not stamped: a DESTROYED environment, and one whose latest successful DESTROY is newer than its
-- latest successful DEPLOY — a DESTROY success clears the stamp on purpose (lib/jobs/finalize-
-- deployment.ts), and this runs on EVERY migrate, so it must never undo a recorded teardown.
-- Idempotent: once stamped, an environment no longer matches. A function, so the integration suite
-- runs the same statement migrate runs. The DO block reports a count only, and a failure is a
-- WARNING, never a failed migrate.
CREATE OR REPLACE FUNCTION public.backfill_env_deploy_stamps() RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE n BIGINT;
BEGIN
  UPDATE public.project_environments e
     SET last_deployed_at = d.done
    FROM (
      SELECT j.environment_id, max(coalesce(j.completed_at, j.updated_at)) AS done
        FROM public.jobs j
       WHERE j.job_type = 'DEPLOY' AND j.status = 'SUCCESS' AND j.environment_id IS NOT NULL
       GROUP BY j.environment_id
    ) d
   WHERE e.id = d.environment_id
     AND e.last_deployed_at IS NULL
     AND e.status NOT IN ('DESTROYED', 'RELEASED')
     AND NOT EXISTS (
       SELECT 1 FROM public.jobs x
        WHERE x.environment_id = e.id
          AND x.job_type = 'DESTROY' AND x.status = 'SUCCESS'
          AND coalesce(x.completed_at, x.updated_at) >= d.done
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

DO $$
DECLARE n BIGINT;
BEGIN
  n := public.backfill_env_deploy_stamps();
  IF n > 0 THEN
    RAISE NOTICE 'environments stamped with their last successful deploy: %', n;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'deploy-stamp backfill skipped: %', SQLERRM;
END $$;

-- The other direction: a project that changes org takes its components with it. Without this, the
-- child trigger above keeps new writes right while every EXISTING row keeps the old org — drift by
-- omission. The child UPDATE this issues fires the child trigger, which re-derives from the row this
-- statement just updated and so agrees. If the project's org is being set to NULL, that child
-- trigger raises and the whole UPDATE of `projects` fails: a project cannot lose its org while it
-- still has components. Definer rights for the same reason as above — the rewrite must reach every
-- child row, not the subset the caller's scope can see.
CREATE OR REPLACE FUNCTION public.propagate_project_org_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY public.project_component_tables() LOOP
    EXECUTE format(
      'UPDATE public.%I SET org_id = $1 WHERE project_id = $2 AND org_id IS DISTINCT FROM $1', tbl)
      USING NEW.org_id, NEW.id;
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_propagate_org_id ON public.projects;
CREATE TRIGGER projects_propagate_org_id
  AFTER UPDATE OF org_id ON public.projects
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_project_org_id();

-- ── Tenant RLS backstop. Coarse org-isolation (org_id = app.current_org) OR'd with
-- the per-owner check (user_id = app.current_owner); both set per-transaction by
-- withScope(). Community: org_id = user_id and current_org = current_owner, so the
-- two are identical — isolation is unchanged. Fine-grained decisions live in the PDP
-- (lib/authz). NULL when unset → deny. Service/superuser bypasses RLS. ──

-- Owned tables (direct user_id + org_id) whose rows are the USER's own, wherever they sit: every
-- insert into these stamps org_id = user_id (a thread, a widget, an artifact, a feedback vote), or
-- they are written and read only by the service role (the AI ledger and grants). The owner arm is
-- what lists a user's own rows in every org they act from.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['agent_threads', 'ai_usage_ledger', 'ai_credit_grant', 'thread_widgets', 'agent_artifacts', 'agent_message_feedback']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (user_id = current_setting(''app.current_owner'', true)::uuid
                OR org_id = current_setting(''app.current_org'', true)::uuid)
         WITH CHECK (user_id = current_setting(''app.current_owner'', true)::uuid
                OR org_id = current_setting(''app.current_org'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- Org-bounded tables: rows that belong to an ORGANIZATION, not to the person who wrote them. Visible
-- in the org they belong to (org_id = current_org) and, from any scope, in the caller's PERSONAL org
-- (org_id = current_owner: a personal org's id IS its user's id). The arm is on `org_id` alone — the
-- console twin of the CLI's `org_id IN (<org>, <personal org>)` (app/api/jobs/route.ts) — so a row
-- is reachable only from the org it belongs to, whoever's id is in `user_id`. Visibility follows
-- the row's organization, never its author.
--
-- What each arm keeps:
--   * `org_id = current_org` — every row of the org the request is scoped to.
--   * `org_id = current_owner` — the personal org from every scope: the pre-#3942 runner jobs that
--     were stamped `org_id = <user id>` while their author acted in a team org stay listed there,
--     exactly as `GET /api/jobs` lists them, and a legacy per-user `agent_context` row stays readable.
--   * Community: current_org = current_owner = user id and every row is stamped org_id = user id
--     (set_org_id / set_org_id_from_project fall back to the session's org, which is the user), so
--     both arms name the same single tenant.
--
-- Rows with no org_id would match neither arm; the backfills above (`set_org_id` loop for projects,
-- agent_context and org_signing_key, and the jobs backfill) leave none before this runs.
--
-- The tables whose policies reach these through a sub-select — project_environments and the other
-- project child tables, the component family's owner arm, job_logs, audit_log, topic_subscriptions,
-- cluster_admins, service_bindings — inherit the same bound: a policy's sub-select on `projects` or
-- `jobs` is itself filtered by that table's policy, so it can only return rows this one admits.
-- tests/integration/jobs-org-bounded-reads.test.ts drives that for project_environments and job_logs.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['projects', 'jobs', 'agent_context', 'org_signing_key']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)
         WITH CHECK (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- Support cases (tiered): org-owned, but visibility depends on the caller's role. The
-- app sets a third GUC `app.support_all` = 'true' when the caller holds the PDP
-- `support_case:manage_support` capability (owner/admin) — they see EVERY case in the
-- org; everyone else sees only cases they opened (user_id = current_owner). Always
-- org-scoped first (org_id = current_org). `support_all` unset → own-only (fail closed).
-- Community/personal orgs: org_id == user_id == current_owner, so this collapses to
-- exactly today's behavior. WITH CHECK mirrors USING so an admin can update (resolve/
-- reply-bump) a member's case, while the app pins user_id to the requester on insert.
DO $$
BEGIN
  ALTER TABLE public.support_cases ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_all ON public.support_cases;
  CREATE POLICY owner_all ON public.support_cases FOR ALL
    USING (org_id = current_setting('app.current_org', true)::uuid
           AND (coalesce(current_setting('app.support_all', true), '') = 'true'
                OR user_id = current_setting('app.current_owner', true)::uuid))
    WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
           AND (coalesce(current_setting('app.support_all', true), '') = 'true'
                OR user_id = current_setting('app.current_owner', true)::uuid));
END $$;

-- Chat-turn claims (ADR 0003 §4.3, #5730): USER-only, with no org arm — deliberately outside the
-- owner_all loop above. A thread is its user's (org_id = owner) and is listed in every org, and the
-- claim key (thread_id, turn_id, attempt_key) carries no org, so one turn is one turn whichever org's
-- tab drives it: two orgs' tabs sending it collide on the key and this policy shows BOTH of them the
-- row they collide on. The org a turn bills to is the `billing_org_id` column, not a visibility rule.
-- ENABLE first — without it the policy is inert. Not FORCEd, as no table here is. Acceptance,
-- heartbeat and finalize run on the service role (RLS-bypassing) and name `user_id = $actor`
-- explicitly; ownership of the thread is proved there by a locked read, not by a foreign key (there
-- is none: a claim outlives its thread's delete, and Postgres skips row security for FK checks).
-- This policy governs the app-role reads (getThread's `inFlight`, createThread's running-claim probe).
DO $$
BEGIN
  ALTER TABLE public.agent_turn_claims ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_only ON public.agent_turn_claims;
  CREATE POLICY owner_only ON public.agent_turn_claims FOR ALL
    USING (user_id = current_setting('app.current_owner', true)::uuid)
    WITH CHECK (user_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- Elench drafts (ADR 0001 §3.3, #5737): USER **AND** ORG — deliberately outside the owner_all OR
-- loop above. Under that OR, every member of the org named by app.current_org would read every
-- member's drafts, and a draft is unsent composer text that may hold a pasted kubeconfig or token
-- (§9). So both columns must match: an org owner or admin cannot read a member's draft, and the
-- user's own draft in another org is invisible here too. Community/personal: org_id == user id ==
-- current_owner, so this is the same row set. Unset GUCs are NULL, and NULL denies. ENABLE first —
-- without it the policy is inert. NOT FORCEd, as no table here is: the two functions below rely on
-- the table owner bypassing it (and raise if it is ever forced, see their note). The retention sweep
-- (lib/elench/drafts-sweep.ts) and the erasure executor (lib/privacy/erasure-plan.ts) run on the
-- service role (RLS-bypassing) and name their rows explicitly.
DO $$
BEGIN
  ALTER TABLE public.elench_drafts ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_only ON public.elench_drafts;
  CREATE POLICY owner_only ON public.elench_drafts FOR ALL
    USING (user_id = current_setting('app.current_owner', true)::uuid
           AND org_id = current_setting('app.current_org', true)::uuid)
    WITH CHECK (user_id = current_setting('app.current_owner', true)::uuid
           AND org_id = current_setting('app.current_org', true)::uuid);
END $$;

-- The two OWNER-PINNED cross-org functions (ADR 0001 §3.3). Deleting a thread (`deleteThread`,
-- app/server/actions/agent.ts) calls the purge in its own transaction, together with the thread's
-- tombstone (purge first, then tombstone), to remove the caller's drafts of that conversation in
-- EVERY org (the same conversation id in two orgs is two rows, §3.2), which the policy above cannot
-- do from one org's scope — so these run with definer rights. The count is
-- read by `countDraftsOfConversation` (app/server/actions/elench-drafts.ts) for the delete confirm.
-- What keeps them safe:
--   * The owner is read from `app.current_owner`, the GUC withScope sets, NEVER from an argument, so
--     no caller can point either function at another user. Unset → NULL → no row matches.
--   * The only argument is a conversation id, and the only predicates besides the owner pin are
--     equality on it and, in `count_…`, a constant filter on the row's own status: definer rights
--     widen the ORG, never the USER.
--   * `count_…` returns a number and nothing else, so it reveals no content, and only the caller's
--     own count. It skips `status = 'discarded'` (#5855): the delete confirm it feeds says "your
--     unsent draft", and a discarded draft is not unsent. The purge does NOT skip them — deleting the
--     thread removes the caller's drafts of it in every status.
--   * `SET row_security = off`, as derive_component_org_id and project_environments_require_one_
--     default above: for an owner that bypasses the policy it is a no-op, but if these functions are
--     ever owned by a role that IS subject to the policy — not the table owner, or the table gains
--     FORCE ROW LEVEL SECURITY under a non-BYPASSRLS owner — Postgres RAISES instead of silently
--     purging only the current org's rows (#5512 review advisory A11). NOTE the boundary: an owner
--     that is a superuser or BYPASSRLS ignores FORCE entirely, so for such an owner forcing changes
--     nothing and there is nothing to raise about; the purge still reaches every org.
--   * `search_path` is pinned so a SECURITY DEFINER body never resolves a name through the caller's
--     path; every reference is schema-qualified as well.
--   * EXECUTE is revoked from PUBLIC (a function is executable by PUBLIC by default) and granted to
--     the app role only.
CREATE OR REPLACE FUNCTION public.purge_elench_drafts_of_conversation(p_conversation uuid)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
  WITH d AS (
    DELETE FROM public.elench_drafts
     WHERE user_id = current_setting('app.current_owner', true)::uuid
       AND conversation_id = p_conversation
    RETURNING 1
  )
  SELECT count(*)::int FROM d
$$;

CREATE OR REPLACE FUNCTION public.count_elench_drafts_of_conversation(p_conversation uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
  SELECT count(*)::int
    FROM public.elench_drafts
   WHERE user_id = current_setting('app.current_owner', true)::uuid
     AND conversation_id = p_conversation
     AND status <> 'discarded'
$$;

REVOKE ALL ON FUNCTION public.purge_elench_drafts_of_conversation(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.count_elench_drafts_of_conversation(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_elench_drafts_of_conversation(uuid) TO alethia_app;
GRANT EXECUTE ON FUNCTION public.count_elench_drafts_of_conversation(uuid) TO alethia_app;

-- ── The console's real-time bus, `turns` and `drafts` topics (#7005, #7006; see emit_change above).
-- Identifiers only, as every producer in this file. lib/realtime/routing.ts delivers each to exactly
-- the streams whose RLS arm could read the row, and tests/integration/realtime-notify-elench.test.ts
-- pins what each write emits, both ways.
--
-- `turns`: a chat turn's claim started or ended (agent_turn_claims, ADR 0003). It ends the Elench
-- conversation's "Being answered in another tab or device" wait (ADR 0001 D20), which re-reads
-- `getThread` on the hint. The policy is `owner_only` with no org arm (a thread is its user's in every
-- org), so the notice carries the user and NO org, and routes to `own:<user>`, which every stream of
-- that person holds and nobody else's does. The id is the THREAD's (the conversation knows it), not
-- the claim's.
CREATE OR REPLACE FUNCTION public.notify_turn_claim_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.emit_change('turns', NEW.thread_id, NULL, NEW.user_id, NULL);
  RETURN NULL;
END;
$$;

-- INSERT is an accepted turn. On UPDATE only what `inFlight` reads moves it: the state (running →
-- answered / failed / expired, and back to running on a re-arm), the attempt and its token.
-- Deliberately NOT listed: lease_until and updated_at, which every route heartbeat renews (every
-- 30 s per running turn, ADR 0003 §8.2) and which must emit nothing. A lease that lapses with no
-- write is caught by the `release-ai-holds` sweep, whose `expired` write emits. No DELETE trigger:
-- only the retention pass deletes claims, in bulk, and only terminal ones, which no reader shows.
DROP TRIGGER IF EXISTS agent_turn_claims_notify_change_ins ON public.agent_turn_claims;
CREATE TRIGGER agent_turn_claims_notify_change_ins
  AFTER INSERT ON public.agent_turn_claims
  FOR EACH ROW EXECUTE FUNCTION public.notify_turn_claim_change();
DROP TRIGGER IF EXISTS agent_turn_claims_notify_change_upd ON public.agent_turn_claims;
CREATE TRIGGER agent_turn_claims_notify_change_upd
  AFTER UPDATE ON public.agent_turn_claims
  FOR EACH ROW WHEN (
    (OLD.state, OLD.attempt_no, OLD.token) IS DISTINCT FROM (NEW.state, NEW.attempt_no, NEW.token)
  )
  EXECUTE FUNCTION public.notify_turn_claim_change();

-- `drafts`: an Elench draft row changed (ADR 0001). It replaces the drafts store's 60 s / 10 s
-- `listDrafts` poll. The policy is user AND org, so the notice carries both and routes to
-- `ou:<org>:<user>` alone: the owner's streams in that org, never a teammate's, never the owner's in
-- another org. NO id: a draft's row id is never shown to a client (the key is its conversation), and
-- the store re-lists its scope whatever row moved.
CREATE OR REPLACE FUNCTION public.notify_elench_draft_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('drafts', NULL, OLD.org_id, OLD.user_id, OLD.project_id);
  ELSE
    PERFORM public.emit_change('drafts', NULL, NEW.org_id, NEW.user_id, NEW.project_id);
  END IF;
  RETURN NULL;
END;
$$;

-- The columns `listDrafts` shows that a write moves: every content write bumps `revision`; a claim,
-- consume, release, discard, restore or lease settle moves `status` and the claim; `failed_send`,
-- `last_sent`, `thread_seen` and `title` are listed too. Deliberately NOT listed: `claimed_at`, which
-- the claim heartbeat renews every 20 s (D34) and which must emit nothing, and `updated_at` /
-- `last_writer`, which move only with a write already listed. A claim whose holder goes silent has no
-- write at all; the store re-lists at its lease's end for that (lib/stores/elench-drafts/store.ts).
DROP TRIGGER IF EXISTS elench_drafts_notify_change_ins ON public.elench_drafts;
CREATE TRIGGER elench_drafts_notify_change_ins
  AFTER INSERT ON public.elench_drafts
  FOR EACH ROW EXECUTE FUNCTION public.notify_elench_draft_change();
DROP TRIGGER IF EXISTS elench_drafts_notify_change_upd ON public.elench_drafts;
CREATE TRIGGER elench_drafts_notify_change_upd
  AFTER UPDATE ON public.elench_drafts
  FOR EACH ROW WHEN (
    (OLD.revision, OLD.status, OLD.claim_token, OLD.failed_send, OLD.last_sent, OLD.thread_seen, OLD.title)
    IS DISTINCT FROM
    (NEW.revision, NEW.status, NEW.claim_token, NEW.failed_send, NEW.last_sent, NEW.thread_seen, NEW.title)
  )
  EXECUTE FUNCTION public.notify_elench_draft_change();
DROP TRIGGER IF EXISTS elench_drafts_notify_change_del ON public.elench_drafts;
CREATE TRIGGER elench_drafts_notify_change_del
  AFTER DELETE ON public.elench_drafts
  FOR EACH ROW EXECUTE FUNCTION public.notify_elench_draft_change();

-- Kubeconfig mint requests (#5280): a row holds a client's ephemeral PUBLIC key and, once the runner
-- has posted, a SEALED (HPKE) credential only that client can open. Org-scoped AND actor-scoped:
-- unlike `owner_all`'s OR, both must hold. A mint request is its requester's alone — a teammate in
-- the same org has no reason to see it, and through the app role could otherwise DELETE a `ready`
-- row (the read-once consume) out from under its owner. Community/personal: org_id == user id ==
-- current_owner, so this is the same row set. NULL GUCs → deny. The runner's result post and the
-- expiry sweep run on the service role (RLS-bypassing) and filter on id / job_id / org explicitly.
DO $$
BEGIN
  ALTER TABLE public.kubeconfig_mint_requests ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_all ON public.kubeconfig_mint_requests;
  CREATE POLICY owner_all ON public.kubeconfig_mint_requests FOR ALL
    USING (org_id = current_setting('app.current_org', true)::uuid
           AND actor_user_id = current_setting('app.current_owner', true)::uuid)
    WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
           AND actor_user_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- The mint request's org must BE its cluster's org (and its job's). RLS above checks org_id against
-- the caller's GUC, but nothing there ties cluster_id to that org: a request route that resolved the
-- cluster wrongly could insert a row in the caller's own org naming ANOTHER org's cluster, and the
-- runner would mint a credential for it. That is a cross-tenant credential issue, so it is refused
-- by the database, not left to every future caller's query. Fires on the service role too (a
-- trigger is not RLS), which is the point: the runner's channel writes through it.
CREATE OR REPLACE FUNCTION public.kubeconfig_mint_requests_bind_org()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.project_cluster c
                  WHERE c.id = NEW.cluster_id AND c.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'kubeconfig_mint_requests: cluster % is not in org %', NEW.cluster_id, NEW.org_id
      USING ERRCODE = '42501';
  END IF;
  IF NEW.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.jobs j
                  WHERE j.id = NEW.job_id AND j.org_id = NEW.org_id
                    AND j.job_type = 'MINT_KUBECONFIG'::public.provision_job_type) THEN
    RAISE EXCEPTION 'kubeconfig_mint_requests: job % is not a MINT_KUBECONFIG job in org %', NEW.job_id, NEW.org_id
      USING ERRCODE = '42501';
  END IF;
  -- The credential binding (#5310). A row bound to a service token must name a token that is THIS
  -- requester's, pinned to THIS org: otherwise a writer could bind a mint to somebody else's token
  -- (or another org's), and that token — not the requester — would be the one allowed to collect it.
  IF NEW.service_token_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.cli_service_tokens t
                  WHERE t.id = NEW.service_token_id AND t.organization_id = NEW.org_id
                    AND t.created_by = NEW.actor_user_id) THEN
    RAISE EXCEPTION 'kubeconfig_mint_requests: service token % is not the requester''s token in org %', NEW.service_token_id, NEW.org_id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS kubeconfig_mint_requests_bind_org ON public.kubeconfig_mint_requests;
CREATE TRIGGER kubeconfig_mint_requests_bind_org
  BEFORE INSERT OR UPDATE OF org_id, cluster_id, job_id, actor_user_id, service_token_id ON public.kubeconfig_mint_requests
  FOR EACH ROW EXECUTE FUNCTION public.kubeconfig_mint_requests_bind_org();

-- GitOps credential bindings (#9423): the public ServiceAccount keys an environment's in-cluster
-- git-repo-token refresher is verified against. Org-scoped READ for members (the Deploy tab shows the
-- refresh status); no write policy at all, so the app role writes nothing — the runner's registration
-- route and the refresher's token route run on the service role and filter on ids explicitly.
DO $$
BEGIN
  ALTER TABLE public.gitops_credential_bindings ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS org_read ON public.gitops_credential_bindings;
  CREATE POLICY org_read ON public.gitops_credential_bindings FOR SELECT
    USING (org_id = current_setting('app.current_org', true)::uuid);
END $$;

-- A binding's org must BE its environment's org. The registration route copies org_id from the deploy
-- job, but nothing in RLS ties environment_id to that org, and the token route mints with the
-- binding's org_id: a row naming another org's environment would let one org's cluster mint for
-- repos read under the wrong installation. Refused by the database, on the service role too.
CREATE OR REPLACE FUNCTION public.gitops_credential_bindings_bind_org()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                  WHERE e.id = NEW.environment_id AND e.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'gitops_credential_bindings: environment % is not in org %', NEW.environment_id, NEW.org_id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS gitops_credential_bindings_bind_org ON public.gitops_credential_bindings;
CREATE TRIGGER gitops_credential_bindings_bind_org
  BEFORE INSERT OR UPDATE OF org_id, environment_id ON public.gitops_credential_bindings
  FOR EACH ROW EXECUTE FUNCTION public.gitops_credential_bindings_bind_org();

-- ── Agent surface (spec agent-surface.md §4, seam AGT-S2) ───────────────────────────────────────
-- ORG-BOUNDED, the projects/jobs arm: apply_approvals, org_agent_policy and agent_tool_calls belong
-- to an ORGANIZATION. An approval is decided by any member the PDP lets deploy or destroy on the
-- project (lib/authz), not only by its requester, so the row is visible in the org it belongs to and
-- in the caller's personal org (org_id = current_owner), exactly like jobs. Community: both arms name
-- the same tenant. NULL GUCs deny. ENABLE first — without it the policy is inert. Not FORCEd, as no
-- table here is.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['apply_approvals', 'org_agent_policy', 'agent_tool_calls']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)
         WITH CHECK (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- agent_tool_calls.outcome: rows written before the column existed took its default, 'ok', whatever
-- they recorded. Every writer since states the outcome and writes error_class NULL exactly when it is
-- 'ok', so a row that is 'ok' WITH an error_class is one of those and is reclassified here; once
-- they are reclassified this matches nothing. The rule is the one the old writers followed: a CLI
-- gate row (tool 'cli:…') only ever recorded a refusal; a remote MCP row recorded a refusal's code,
-- which is lower snake_case (McpToolRefusal), or an error's class name or driver code, which is not.
UPDATE public.agent_tool_calls
   SET outcome = CASE
         WHEN tool LIKE 'cli:%' OR error_class ~ '^[a-z][a-z0-9_]*$' THEN 'refused'::public.tool_call_outcome
         ELSE 'error'::public.tool_call_outcome
       END
 WHERE outcome = 'ok' AND error_class IS NOT NULL;

-- access_change_requests (EDN-P1, #8737): ORG-BOUNDED, the apply_approvals shape above. An access
-- change an agent asked for is decided by any person in the org the PDP lets manage members (the
-- access settings' bar, lib/approvals/access-change/decide.ts), not only by its requester, so the row
-- is visible in the org it belongs to. The request is recorded, read and decided under the app role in
-- the caller's scope (withActorScope); nothing reads it on the service role except the display-name
-- lookups, which take ids from rows the scoped read already returned. NULL GUCs deny.
DO $$
BEGIN
  ALTER TABLE public.access_change_requests ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_all ON public.access_change_requests;
  CREATE POLICY owner_all ON public.access_change_requests FOR ALL
    USING (org_id = current_setting('app.current_org', true)::uuid
           OR org_id = current_setting('app.current_owner', true)::uuid)
    WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
           OR org_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- environment_pending_exceptions and org_exception_policy (#10095, S4): ORG-BOUNDED, the
-- apply_approvals shape above. A renewal is made and consumed by any person the PDP lets deploy the
-- project, and the limit is read by everyone who grants an exception, so both are visible in the org
-- they belong to. Read and written under the app role in the caller's scope; the deploy that consumes
-- a renewal does so in its own scoped transaction. NULL GUCs deny.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['environment_pending_exceptions', 'org_exception_policy']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)
         WITH CHECK (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- A renewal names an environment, and RLS checks only org_id: a row naming another org's environment
-- would hand that org's next deploy an exception it never granted. Refused by the database, on the
-- service role too (the gitops_credential_bindings shape).
CREATE OR REPLACE FUNCTION public.environment_pending_exceptions_bind_org()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                  WHERE e.id = NEW.environment_id AND e.org_id = NEW.org_id
                    AND e.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'environment_pending_exceptions: environment % is not in org %', NEW.environment_id, NEW.org_id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS environment_pending_exceptions_bind_org ON public.environment_pending_exceptions;
CREATE TRIGGER environment_pending_exceptions_bind_org
  BEFORE INSERT OR UPDATE OF org_id, project_id, environment_id ON public.environment_pending_exceptions
  FOR EACH ROW EXECUTE FUNCTION public.environment_pending_exceptions_bind_org();

-- agent_oauth_grants: USER **AND** ORG, the kubeconfig_mint_requests shape. A grant is one person's
-- consent to one client; a teammate has no reason to read it and, through the app role, could
-- otherwise widen or delete it. Resolving a token's grant on the MCP request path is expected to
-- run on the service role (RLS-bypassing) and name the consent explicitly.
DO $$
BEGIN
  ALTER TABLE public.agent_oauth_grants ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_only ON public.agent_oauth_grants;
  CREATE POLICY owner_only ON public.agent_oauth_grants FOR ALL
    USING (org_id = current_setting('app.current_org', true)::uuid
           AND user_id = current_setting('app.current_owner', true)::uuid)
    WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
           AND user_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- An approval's org must BE its project's org, its environment must be that project's, and its plan
-- job (and consumed job, once set) must be that project's and environment's. RLS above checks org_id
-- against the caller's GUC, but nothing there ties project_id or plan_job_id to that org: a request
-- path that resolved the plan wrongly could write an approval in the caller's own org naming another
-- org's plan, and the digest binding is only as good as that link. So the database refuses it. A
-- trigger is not RLS: it fires on the service role too. It runs with the caller's rights, so under
-- the app role the lookups are themselves bounded by the projects/jobs policies — a row the caller
-- cannot see is refused, which is the right answer.
--
-- A project delete (#8877) names no environment and no job, so it is bound to its project alone. Its
-- row outlives the project: the project link is SET NULL, and that referential UPDATE (the only way
-- project_id becomes null) is let through, since there is no project left to bind. An INSERT must
-- name a project. The same SET NULL reaches an environment-bound row in the instant before the
-- environment's own cascade deletes it, so that UPDATE is let through too.
CREATE OR REPLACE FUNCTION public.apply_approvals_bind_target()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.project_id IS NULL THEN
    IF TG_OP = 'UPDATE' AND OLD.project_id IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'apply_approvals: an approval must name its project'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.projects p
                 WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'apply_approvals: project % is not in org %', NEW.project_id, NEW.org_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.operation::text = 'delete_project' THEN
    -- apply_approvals_target_shape holds environment_id and plan_job_id null here; nothing to bind.
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                 WHERE e.id = NEW.environment_id AND e.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'apply_approvals: environment % is not in project %', NEW.environment_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.jobs j
                 WHERE j.id = NEW.plan_job_id AND j.project_id = NEW.project_id
                   AND j.environment_id = NEW.environment_id) THEN
    RAISE EXCEPTION 'apply_approvals: plan job % is not in environment %', NEW.plan_job_id, NEW.environment_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.consumed_job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.jobs j
                 WHERE j.id = NEW.consumed_job_id AND j.project_id = NEW.project_id
                   AND j.environment_id = NEW.environment_id) THEN
    RAISE EXCEPTION 'apply_approvals: job % is not in environment %', NEW.consumed_job_id, NEW.environment_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS apply_approvals_bind_target ON public.apply_approvals;
CREATE TRIGGER apply_approvals_bind_target
  BEFORE INSERT OR UPDATE OF org_id, project_id, environment_id, plan_job_id, consumed_job_id, operation ON public.apply_approvals
  FOR EACH ROW EXECUTE FUNCTION public.apply_approvals_bind_target();

-- ── The git wave (spec git-app-pr-loop.md §4.8, seam GIT-S1) ────────────────────────────────────
--
-- CHILD ROWS TAKE THEIR ORG FROM THEIR PARENT. git_installation_repos, git_pull_requests and
-- git_pr_plans each carry `org_id`, a copy of the org of the installation they hang from (repo →
-- installation, pull request → repo, plan → pull request). As for the project component family
-- (derive_component_org_id above), the copy is the DATABASE's, not the app's: the trigger OVERWRITES
-- org_id from the parent on every insert and on every update that names the parent or org_id, and
-- raises when the parent yields none. The `<table>_org_id_present` CHECKs make NULL unstorable on any path
-- that skips the trigger. Definer rights for the reason derive_component_org_id states: the value is
-- the parent's real org, never the subset of the parent table the caller's RLS shows, and it lands
-- only on the caller's own row, which the owner_all policy below then checks.
--
-- TG_ARGV[0] is the parent table, TG_ARGV[1] the child's foreign-key column. The parent's own org
-- is fixed: git_installations refuses an org_id change below (one installation binds to one org,
-- spec §4.6), so there is nothing to propagate down.
CREATE OR REPLACE FUNCTION public.derive_org_id_from_parent()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE parent_id uuid;
BEGIN
  parent_id := (to_jsonb(NEW) ->> TG_ARGV[1])::uuid;
  EXECUTE format('SELECT org_id FROM public.%I WHERE id = $1', TG_ARGV[0])
    INTO NEW.org_id USING parent_id;
  IF NEW.org_id IS NULL THEN
    RAISE EXCEPTION 'cannot derive %.org_id: % % does not exist or has no org',
      TG_TABLE_NAME, TG_ARGV[0], parent_id
      USING ERRCODE = 'not_null_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS git_installation_repos_derive_org_id ON public.git_installation_repos;
CREATE TRIGGER git_installation_repos_derive_org_id
  BEFORE INSERT OR UPDATE OF git_installation_id, org_id ON public.git_installation_repos
  FOR EACH ROW EXECUTE FUNCTION public.derive_org_id_from_parent('git_installations', 'git_installation_id');

DROP TRIGGER IF EXISTS git_pull_requests_derive_org_id ON public.git_pull_requests;
CREATE TRIGGER git_pull_requests_derive_org_id
  BEFORE INSERT OR UPDATE OF repo_id, org_id ON public.git_pull_requests
  FOR EACH ROW EXECUTE FUNCTION public.derive_org_id_from_parent('git_installation_repos', 'repo_id');

DROP TRIGGER IF EXISTS git_pr_plans_derive_org_id ON public.git_pr_plans;
CREATE TRIGGER git_pr_plans_derive_org_id
  BEFORE INSERT OR UPDATE OF pull_request_id, org_id ON public.git_pr_plans
  FOR EACH ROW EXECUTE FUNCTION public.derive_org_id_from_parent('git_pull_requests', 'pull_request_id');

-- One installation binds to one org, for good (spec §4.6). Moving an installation to another org
-- would carry every repository, pull request and plan under it along, and would let whoever holds
-- the new org read the old one's pull request history. Binding to another org is a new
-- installation; this refuses the move.
CREATE OR REPLACE FUNCTION public.git_installations_org_is_fixed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'git_installations: installation % is bound to org % and cannot move', OLD.id, OLD.org_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS git_installations_org_is_fixed ON public.git_installations;
CREATE TRIGGER git_installations_org_is_fixed
  BEFORE UPDATE OF org_id ON public.git_installations
  FOR EACH ROW EXECUTE FUNCTION public.git_installations_org_is_fixed();

-- A pull request's plan must plan an environment of the pull request's own org, and its PLAN job
-- (once set) must be a job of that environment. The derivation above makes org_id the pull
-- request's; nothing in it ties environment_id or plan_job_id to that org, so a loop that resolved
-- an environment wrongly could record another org's environment, or another environment's plan
-- digest, as what a merge is checked against. The comparison is against the PULL REQUEST's org read
-- here, not NEW.org_id, so it does not depend on the order the two BEFORE triggers fire in. Invoker
-- rights, as apply_approvals_bind_target: under the app role a row the caller cannot see is refused.
CREATE OR REPLACE FUNCTION public.git_pr_plans_bind_target()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1
                   FROM public.git_pull_requests pr
                   JOIN public.project_environments e ON e.id = NEW.environment_id
                   JOIN public.projects p ON p.id = e.project_id
                  WHERE pr.id = NEW.pull_request_id AND p.org_id = pr.org_id) THEN
    RAISE EXCEPTION 'git_pr_plans: environment % is not in the org of pull request %', NEW.environment_id, NEW.pull_request_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.plan_job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.jobs j
                 WHERE j.id = NEW.plan_job_id AND j.environment_id = NEW.environment_id
                   AND j.job_type = 'PLAN'::public.provision_job_type) THEN
    RAISE EXCEPTION 'git_pr_plans: job % is not a plan of environment %', NEW.plan_job_id, NEW.environment_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS git_pr_plans_bind_target ON public.git_pr_plans;
CREATE TRIGGER git_pr_plans_bind_target
  BEFORE INSERT OR UPDATE OF pull_request_id, environment_id, plan_job_id ON public.git_pr_plans
  FOR EACH ROW EXECUTE FUNCTION public.git_pr_plans_bind_target();

-- A proposal attached to a project must be in that project's org. RLS checks org_id against the
-- caller's GUC; nothing there ties project_id to it, so a create flow that resolved the project
-- wrongly could attach a proposal in the caller's org to another org's project, and the canvas of
-- that project would draw it. Invoker rights, as above.
CREATE OR REPLACE FUNCTION public.design_proposals_bind_project()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.projects p
                 WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'design_proposals: project % is not in org %', NEW.project_id, NEW.org_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS design_proposals_bind_project ON public.design_proposals;
CREATE TRIGGER design_proposals_bind_project
  BEFORE INSERT OR UPDATE OF org_id, project_id ON public.design_proposals
  FOR EACH ROW EXECUTE FUNCTION public.design_proposals_bind_project();

-- ORG-BOUNDED, the projects/jobs arm: proposals, installations and everything under them belong to
-- an ORGANIZATION, and are visible in the org they belong to and in the caller's personal org,
-- exactly like jobs. Community: both arms name the same tenant. NULL GUCs deny. ENABLE first —
-- without it the policy is inert. Not FORCEd, as no table here is.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['design_proposals', 'git_installations', 'git_installation_repos',
                                 'git_pull_requests', 'git_pr_plans', 'git_install_requests']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)
         WITH CHECK (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- SERVICE ROLE ONLY. git_webhook_deliveries is written by the webhook route before any user is
-- known, and git_app_registrations holds an App's private key, webhook secret and client secret
-- (encrypted). RLS enabled with no app policy denies the app role every row; for the registrations
-- the grant is revoked as well, so no app-role query can name the table at all, as for the
-- enterprise tables further down. The top-of-file GRANT re-runs on every migrate, so the REVOKE must stay
-- below it.
ALTER TABLE public.git_webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.git_app_registrations ENABLE ROW LEVEL SECURITY;
-- git_app_registration_states (GIT-G8): a started self-hosted App setup. It holds no secret, but it
-- is instance-wide (not any one org's) and only the setup routes read it, on the service role.
ALTER TABLE public.git_app_registration_states ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.git_app_registrations FROM alethia_app';
    EXECUTE 'REVOKE ALL ON public.git_app_registration_states FROM alethia_app';
  END IF;
END $$;

-- SERVICE ROLE ONLY. git_bot_credentials (#9434) holds an org's GitLab access token or Bitbucket OAuth
-- consumer secret (encrypted), from which the console mints the read-only tokens ArgoCD reads with.
-- RLS enabled with no app policy and the grant revoked, as for git_app_registrations: only
-- lib/git/bot-token/store.ts reads it, on the service role, filtering on the caller's org.
ALTER TABLE public.git_bot_credentials ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.git_bot_credentials FROM alethia_app';
  END IF;
END $$;

-- SERVICE ROLE ONLY. cli_idempotency_keys (CLI-L11b, #6932) holds the stored answers of the CLI's
-- keyed mutating requests, which can carry a secret shown once (sealed, but still nobody else's). Only
-- the CLI routes read and write it, and they run on the service role; every row is scoped to the org
-- and caller that claimed it by its unique key, not by a policy. RLS with no app policy denies the
-- app role every row, and the grant is revoked as well, as for the git App registrations above.
ALTER TABLE public.cli_idempotency_keys ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.cli_idempotency_keys FROM alethia_app';
  END IF;
END $$;

-- Credential tables (scope-aware): a `personal` row is visible only to its author
-- (user_id = current_owner); an `org` row is visible to the whole org
-- (org_id = current_org). This is the coarse blast wall — the fine-grained role
-- (view vs manage) is enforced by the PDP at the app layer (dataroom/spec/mvp/08 + 07).
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['cloud_identities', 'connector_credentials']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS scoped_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY scoped_all ON public.%I FOR ALL
         USING ((scope = ''personal'' AND user_id = current_setting(''app.current_owner'', true)::uuid)
                OR (scope = ''org'' AND org_id = current_setting(''app.current_org'', true)::uuid))
         WITH CHECK ((scope = ''personal'' AND user_id = current_setting(''app.current_owner'', true)::uuid)
                OR (scope = ''org'' AND org_id = current_setting(''app.current_org'', true)::uuid))', tbl);
  END LOOP;
END $$;

-- Cloud inventory + per-tenant CAPABILITIES tables (#928): ownership flows through the parent
-- cloud_identity's scope. Writes come from the console's server-side sync/event-ingester via the service
-- role (RLS-bypassing); this gates tenant reads to identities they own/share. The cloud_capability_*
-- tables share the inventory shape (cloud_identity_id FK) so they inherit the identical owner_all policy.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY[
    'cloud_regions', 'cloud_networks', 'cloud_subnets', 'cloud_nics', 'cloud_dns_zones',
    'cloud_kubernetes_clusters', 'cloud_databases', 'cloud_caches', 'cloud_queues', 'cloud_topics',
    'cloud_nosql_tables', 'cloud_container_registries', 'cloud_secrets', 'cloud_storage_buckets',
    'cloud_resources',
    'cloud_capability_regions', 'cloud_capability_instance_types', 'cloud_capability_services',
    'cloud_capability_quotas', 'cloud_capability_sync_state'
  ]) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (cloud_identity_id IN (
           SELECT id FROM public.cloud_identities ci
            WHERE (ci.scope = ''personal'' AND ci.user_id = current_setting(''app.current_owner'', true)::uuid)
               OR (ci.scope = ''org'' AND ci.org_id = current_setting(''app.current_org'', true)::uuid)))
         WITH CHECK (cloud_identity_id IN (
           SELECT id FROM public.cloud_identities ci
            WHERE (ci.scope = ''personal'' AND ci.user_id = current_setting(''app.current_owner'', true)::uuid)
               OR (ci.scope = ''org'' AND ci.org_id = current_setting(''app.current_org'', true)::uuid)))', tbl);
  END LOOP;
END $$;

-- runners: reads and writes are bounded to the addressed organization or the personal scope, the
-- same arm as the org-bounded tables above: `org_id = current_org OR org_id = current_owner`. A self
-- runner registered in an org is that org's; a self runner in the caller's personal org (org_id =
-- user_id, which includes the pre-#3874 CLI runners) is reachable from every scope of theirs.
-- Managed (platform-fleet) rows have no owner and no org, so they match neither arm and are NOT
-- visible through the tenant RLS path — they would expose fleet topology/COGS to every tenant
-- otherwise. The fleet controller, scaler, runner claim/heartbeat/wake, and the self-managed
-- operator's fleet view all read managed rows via the service role (getServiceDb), which bypasses
-- RLS. Inserts are self runners only.
ALTER TABLE public.runners ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS runners_select ON public.runners;
CREATE POLICY runners_select ON public.runners FOR SELECT
  USING (org_id = current_setting('app.current_org', true)::uuid
         OR org_id = current_setting('app.current_owner', true)::uuid);
DROP POLICY IF EXISTS runners_insert ON public.runners;
CREATE POLICY runners_insert ON public.runners FOR INSERT
  WITH CHECK (operator = 'self'::public.runner_operator
         AND (org_id = current_setting('app.current_org', true)::uuid
              OR org_id = current_setting('app.current_owner', true)::uuid));
DROP POLICY IF EXISTS runners_update ON public.runners;
CREATE POLICY runners_update ON public.runners FOR UPDATE
  USING (org_id = current_setting('app.current_org', true)::uuid
         OR org_id = current_setting('app.current_owner', true)::uuid);
DROP POLICY IF EXISTS runners_delete ON public.runners;
CREATE POLICY runners_delete ON public.runners FOR DELETE
  USING (org_id = current_setting('app.current_org', true)::uuid
         OR org_id = current_setting('app.current_owner', true)::uuid);

-- The project component family (#4116): the org arm binds to the row's OWN org_id column.
--
-- Same visibility as the join-through policy the tables that had one carried before #4116, stated
-- on the column the tables now carry. The old USING was `project_id IN (projects WHERE user_id = owner OR org_id =
-- org)`; `org_id` here equals `projects.org_id` for every row (the derive/propagate triggers and the
-- CHECK above make that structural, not a convention), so the org arm is the same set, and the
-- owner arm still reaches through `projects` because these tables carry no user_id. That sub-select
-- is itself filtered by the `projects` policy, so the owner arm admits only a project of the
-- request's org or the caller's personal org: reads are bounded to the addressed organization or
-- the personal scope. WITH CHECK
-- mirrors USING: the trigger fills org_id BEFORE the check runs, so a write naming another tenant's
-- project arrives here carrying that tenant's org and is refused, as it was before.
--
-- The list is the FAMILY ITSELF — project_component_tables(), the function the derivation trigger,
-- the backfill and the propagation above all read — so no table can carry the derived column without
-- this policy. Until #4848 this loop had its own 17-name literal, and four tables of the family
-- (project_addons, project_services, project_source_repos, project_iac_sources) carried no policy at
-- all: an app-role INSERT naming another tenant's project_id with RETURNING org_id got that tenant's
-- org id back. There is no exception set: tests/integration/component-org-id.test.ts states it as an
-- empty list and fails if any family table lacks RLS or this policy.
--
-- What enabling it on those four changed, as of #4848: every app-role read and write of them runs
-- under withActorScope or withScope with the actor's real org (the rest go through getServiceDb, which
-- bypasses RLS), so the org arm admits every project of that org, as it already did for the other
-- seventeen in the same actions. No withOwnerScope caller touches them; one that did would now be
-- refused on a teammate's project, exactly as it already was on the other seventeen.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY public.project_component_tables() LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR project_id IN (SELECT id FROM public.projects
                   WHERE user_id = current_setting(''app.current_owner'', true)::uuid))
         WITH CHECK (org_id = current_setting(''app.current_org'', true)::uuid
                OR project_id IN (SELECT id FROM public.projects
                   WHERE user_id = current_setting(''app.current_owner'', true)::uuid))', tbl);
  END LOOP;
END $$;

-- Other project child tables (ownership via the parent project)
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY[
    'project_environments', 'project_fabrics', 'project_preview_config',
    'environment_protection_rules', 'environment_promotions', 'promotion_approvals'
  ]) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (project_id IN (SELECT id FROM public.projects
                WHERE user_id = current_setting(''app.current_owner'', true)::uuid
                   OR org_id = current_setting(''app.current_org'', true)::uuid))
         WITH CHECK (project_id IN (SELECT id FROM public.projects
                WHERE user_id = current_setting(''app.current_owner'', true)::uuid
                   OR org_id = current_setting(''app.current_org'', true)::uuid))', tbl);
  END LOOP;
END $$;

-- ── project_environments: EXACTLY one default, enforced at COMMIT (#4127) ────────────────────────
--
-- `project_environments_one_default` (the partial unique index in the drizzle schema) says "no two
-- rows with is_default = true". It says nothing about ZERO — so a project whose environments carry
-- no default was legal, and three readers carried a silent fallback for it
-- (`envs.find(is_default) ?? envs[0]` in lib/queries/cli-config.ts, the `desc(is_default)` sort in
-- lib/cli/resolve-project.ts, and the same `?? environments[0]` in server/actions/projects.ts).
-- Each is an arbitrary pick presented as an answer. The index gives at-most-one; this gives
-- at-least-one, and together they are the "exactly one" the schema header has claimed all along.
--
-- ── WHY A CONSTRAINT TRIGGER, AND WHY DEFERRED ──
--
-- Every legitimate write reaches the correct state only at COMMIT, never statement by statement:
--
--   * `insertProjectWithDefaultFabric` inserts the `projects` row FIRST and its environments in a
--     later statement of the same transaction. Between them the project has zero environments —
--     legitimately.
--   * `projects → project_environments` is ON DELETE CASCADE. An immediate AFTER DELETE check would
--     fire while a project is being deleted, see its environments gone, and block every project
--     deletion. Deferred, the parent row is gone too by the time the check runs, and the
--     `NOT EXISTS (SELECT 1 FROM projects …)` probe below skips.
--   * A future "make this env the default" flow must clear the old flag before setting the new one;
--     the partial unique index forbids doing it in the other order.
--
-- A CHECK constraint cannot express a cross-row predicate, and a plain (non-constraint) trigger
-- cannot be deferred. `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` is the only shape that
-- judges the END STATE. drizzle-kit does not model constraint triggers, which is why this lives
-- here rather than in a generated migration — scripts/migrate.mjs re-applies this file after the
-- DDL on every migrate, so it is re-asserted on every deploy.
--
-- ── THE PROBE RUNS UNDER THE INVOKING ROLE UNLESS WE SAY OTHERWISE ──
--
-- Every console write arrives on the least-privileged `alethia_app` connection, and both `projects`
-- and `project_environments` are RLS-protected. A SECURITY INVOKER check would ask its two
-- questions through those policies: "does the parent exist" and "how many defaults does it have".
-- If a policy hid either answer the check would silently SKIP — the invariant becomes decorative,
-- and a fail-open invariant is worse than none, because the readers above will have been rewritten
-- to trust it. So the function is SECURITY DEFINER (owned by the migration role, which owns these
-- tables and is not subject to their policies) and it measures the real rows.
--
-- Today an invoker-rights version would happen to agree — `project_environments`'s `owner_all`
-- policy is derived from `projects` visibility, so a caller who may write a child can always see
-- the parent. That equivalence is a property of one policy pair, not of the design, and this
-- function must not depend on it.
--
-- `SET row_security = off` is the belt: for the owner it is a NO-OP (no policy applies to them),
-- but should this file ever be applied by a role that IS subject to RLS — or should these tables
-- gain FORCE ROW LEVEL SECURITY — Postgres raises rather than quietly filtering. That asymmetry is
-- the point: it converts the exact fail-open described above into a loud error.
--
-- Definer rights read across tenants, so the OTHER direction was checked too: the RAISE below puts a
-- project id and two counts into a message the caller sees. It can only ever be the caller's OWN
-- project. To make this fire for project P a caller must INSERT, UPDATE or DELETE a
-- project_environments row carrying P — and `owner_all`'s WITH CHECK/USING resolve P through
-- `projects` visibility first, so a write naming someone else's project is rejected before the
-- trigger is ever queued. That includes the move case (`SET project_id = <other tenant>`), where
-- WITH CHECK tests the NEW row. So the definer rights widen what the CHECK can see, never what the
-- caller can learn.
--
-- ── SCOPE: this does NOT require a project to have any environments ──
--
-- The predicate is "a project's environments, IF IT HAS ANY, contain exactly one default". A
-- project with no environments at all never fires this trigger (it only fires on
-- project_environments DML) and is deliberately left alone: "every project has at least one
-- environment" is a strictly larger invariant — 33 call sites create a bare project today, and the
-- readers this issue is about already treat "no environments" as its own distinct, reported outcome
-- (`CliEnvTarget.no-environments`), never as a guess. Enforcing it belongs to its own unit, with a
-- trigger on `projects` and the fixtures to match.

-- Trigger first, then the function: DROP FUNCTION refuses while a trigger depends on it, and this
-- file's convention (see the 42P13 note in .claude/skills/db-pipeline/SKILL.md) is an explicit drop
-- rather than CREATE OR REPLACE, so a changed signature does not fail the whole migrate.
--
-- AND BOTH DROPS PRECEDE THE REPAIR BELOW, which is not cosmetic ordering. The trigger is
-- DEFERRABLE INITIALLY DEFERRED and `migrate.mjs:114` applies this whole file through one
-- `sql.unsafe()` — a single implicit transaction. On a RE-APPLY over a database that already holds
-- the trigger AND a violating project, a repair written after this point queues deferred
-- after-trigger events, the DROP then removes the trigger those queued events name, and Postgres
-- raises at COMMIT — failing the programmables phase and the deploy. That is exactly the recovery
-- case the repair exists to serve, so the repair must run with no trigger present at all.
DROP TRIGGER IF EXISTS project_environments_one_default_check ON public.project_environments;
DROP FUNCTION IF EXISTS public.project_environments_require_one_default();

-- The repair, re-asserted. This is the SAME expression migration 0150 ran (Step 3), kept here for
-- the same reason 0150 duplicated the org_id backfill from this file: a constraint trigger does NOT
-- validate existing rows, so creating it over a database holding a violation enforces nothing until
-- something next touches that project — and then it raises on an unrelated write. Idempotent: after
-- 0150 (and after the trigger below exists) it matches nothing. It runs AFTER both DROPs and BEFORE
-- the CREATE, so no trigger exists while it runs — see the note above the drops for why "before the
-- CREATE" alone was not enough.
WITH needing AS (
  SELECT project_id
    FROM public.project_environments
   GROUP BY project_id
  HAVING bool_or(is_default) IS NOT TRUE
), pick AS (
  SELECT DISTINCT ON (e.project_id) e.id
    FROM public.project_environments e
    JOIN needing n ON n.project_id = e.project_id
   ORDER BY e.project_id, e.created_at, e.id
)
UPDATE public.project_environments
   SET is_default = true,
       updated_at = now()
 WHERE id IN (SELECT id FROM pick);

CREATE FUNCTION public.project_environments_require_one_default()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  pids     uuid[];
  pid      uuid;
  total    integer;
  defaults integer;
BEGIN
  -- An UPDATE that MOVES an environment between projects can break the invariant at both ends, so
  -- both are checked. NEW is unassigned on DELETE and OLD on INSERT — referencing the wrong one
  -- raises inside plpgsql, hence the explicit TG_OP branch rather than a COALESCE.
  IF TG_OP = 'INSERT' THEN
    pids := ARRAY[NEW.project_id];
  ELSIF TG_OP = 'DELETE' THEN
    pids := ARRAY[OLD.project_id];
  ELSIF NEW.project_id IS DISTINCT FROM OLD.project_id THEN
    pids := ARRAY[OLD.project_id, NEW.project_id];
  ELSE
    pids := ARRAY[NEW.project_id];
  END IF;

  FOREACH pid IN ARRAY pids LOOP
    CONTINUE WHEN pid IS NULL;

    -- The parent is gone: a cascade delete, or the whole project rolled away in this transaction.
    -- There is nothing left to hold a default, so the invariant is vacuous. THIS is the branch that
    -- keeps project deletion working, and the reason the check has to be deferred to see it.
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM public.projects WHERE id = pid);

    SELECT count(*), count(*) FILTER (WHERE is_default)
      INTO total, defaults
      FROM public.project_environments
     WHERE project_id = pid;

    -- total = 0 → the project has no environments; see the SCOPE note above.
    -- defaults > 1 is already impossible (project_environments_one_default), but it is reported
    -- rather than assumed away, so dropping that index degrades this check instead of blinding it.
    IF total > 0 AND defaults <> 1 THEN
      RAISE EXCEPTION
        'project % has % environment(s) but % default: exactly one must have is_default = true',
        pid, total, defaults
        USING ERRCODE = 'integrity_constraint_violation',
              HINT = 'Set is_default = true on exactly one project_environments row for this project.';
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

-- NO `REVOKE ... FROM PUBLIC` on this function, deliberately — the usual SECURITY DEFINER hygiene
-- would be a risk here with nothing to buy. `RETURNS TRIGGER` already forbids an ordinary call
-- ("trigger functions can only be called as triggers", 0A000), so PUBLIC's default EXECUTE grant is
-- not a definer-rights entry point; and every other trigger function in this file relies on that
-- same default, because the EXECUTE check happens at CREATE TRIGGER against the CREATOR, not on the
-- role whose write fires it. Revoking here would be the only place in the file betting on that.
--
-- What the app role cannot do is turn the check off: `ALTER TABLE … DISABLE TRIGGER` needs table
-- ownership and `session_replication_role` needs superuser, and alethia_app is neither. It can call
-- SET CONSTRAINTS, which only moves the check EARLIER (to the statement) — never away.

-- `UPDATE OF is_default, project_id` and not a bare UPDATE: (total, defaults) can only move when one
-- of those two columns is written, and environment `status` is updated on every job transition. The
-- narrow event list keeps the hot path free of a per-row count at commit.
CREATE CONSTRAINT TRIGGER project_environments_one_default_check
  AFTER INSERT OR DELETE OR UPDATE OF is_default, project_id ON public.project_environments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.project_environments_require_one_default();

-- topic_subscriptions: normalized child of project_topics (no direct project_id), so tenancy flows
-- through the parent topic → project — the same join-through shape as the support-case child tables.
-- FOR ALL because the app delete+reinserts these on every save (RLS is the tenancy wall).
ALTER TABLE public.topic_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_all ON public.topic_subscriptions;
CREATE POLICY owner_all ON public.topic_subscriptions FOR ALL
  USING (topic_id IN (SELECT t.id FROM public.project_topics t
         JOIN public.projects p ON p.id = t.project_id
         WHERE p.user_id = current_setting('app.current_owner', true)::uuid
            OR p.org_id = current_setting('app.current_org', true)::uuid))
  WITH CHECK (topic_id IN (SELECT t.id FROM public.project_topics t
         JOIN public.projects p ON p.id = t.project_id
         WHERE p.user_id = current_setting('app.current_owner', true)::uuid
            OR p.org_id = current_setting('app.current_org', true)::uuid));

-- cluster_admins: normalized child of project_cluster (no direct project_id) — tenancy flows through
-- the parent cluster → project, same join-through shape as topic_subscriptions.
ALTER TABLE public.cluster_admins ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_all ON public.cluster_admins;
CREATE POLICY owner_all ON public.cluster_admins FOR ALL
  USING (cluster_id IN (SELECT c.id FROM public.project_cluster c
         JOIN public.projects p ON p.id = c.project_id
         WHERE p.user_id = current_setting('app.current_owner', true)::uuid
            OR p.org_id = current_setting('app.current_org', true)::uuid))
  WITH CHECK (cluster_id IN (SELECT c.id FROM public.project_cluster c
         JOIN public.projects p ON p.id = c.project_id
         WHERE p.user_id = current_setting('app.current_owner', true)::uuid
            OR p.org_id = current_setting('app.current_org', true)::uuid));

-- service_bindings: a binding belongs to a service XOR a chart workload, so its tenancy is a 2-path
-- join-through — visible when EITHER owner resolves to the org's project. service_binding_injections
-- inherit tenancy through their parent binding (the same predicate, one hop further).
ALTER TABLE public.service_bindings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_all ON public.service_bindings;
CREATE POLICY owner_all ON public.service_bindings FOR ALL
  USING (service_id IN (SELECT s.id FROM public.project_services s
             JOIN public.projects p ON p.id = s.project_id
             WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                OR p.org_id = current_setting('app.current_org', true)::uuid)
      OR chart_workload_id IN (SELECT w.id FROM public.project_chart_workloads w
             JOIN public.projects p ON p.id = w.project_id
             WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                OR p.org_id = current_setting('app.current_org', true)::uuid))
  WITH CHECK (service_id IN (SELECT s.id FROM public.project_services s
             JOIN public.projects p ON p.id = s.project_id
             WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                OR p.org_id = current_setting('app.current_org', true)::uuid)
      OR chart_workload_id IN (SELECT w.id FROM public.project_chart_workloads w
             JOIN public.projects p ON p.id = w.project_id
             WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                OR p.org_id = current_setting('app.current_org', true)::uuid));

ALTER TABLE public.service_binding_injections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_all ON public.service_binding_injections;
CREATE POLICY owner_all ON public.service_binding_injections FOR ALL
  USING (binding_id IN (SELECT b.id FROM public.service_bindings b
         WHERE b.service_id IN (SELECT s.id FROM public.project_services s
               JOIN public.projects p ON p.id = s.project_id
               WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                  OR p.org_id = current_setting('app.current_org', true)::uuid)
            OR b.chart_workload_id IN (SELECT w.id FROM public.project_chart_workloads w
               JOIN public.projects p ON p.id = w.project_id
               WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                  OR p.org_id = current_setting('app.current_org', true)::uuid)))
  WITH CHECK (binding_id IN (SELECT b.id FROM public.service_bindings b
         WHERE b.service_id IN (SELECT s.id FROM public.project_services s
               JOIN public.projects p ON p.id = s.project_id
               WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                  OR p.org_id = current_setting('app.current_org', true)::uuid)
            OR b.chart_workload_id IN (SELECT w.id FROM public.project_chart_workloads w
               JOIN public.projects p ON p.id = w.project_id
               WHERE p.user_id = current_setting('app.current_owner', true)::uuid
                  OR p.org_id = current_setting('app.current_org', true)::uuid)));

-- job_logs: visible exactly when the parent job is (the jobs owner_all bound, restated here).
-- audit_log: user reads + inserts own (append-only);
-- runners also write via the RLS-bypassing service role.
ALTER TABLE public.job_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS logs_select ON public.job_logs;
CREATE POLICY logs_select ON public.job_logs FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.jobs j
    WHERE j.id = job_logs.job_id
      AND (j.org_id = current_setting('app.current_org', true)::uuid
           OR j.org_id = current_setting('app.current_owner', true)::uuid)));

-- Support case child tables: tenancy + visibility flow through the parent support_cases
-- (like job_logs) — the subquery uses the SAME tiered predicate (org-scoped, then
-- support_all-or-own), so a reply/attachment/read is visible exactly when its case is.
-- FOR ALL because customers INSERT replies/reads. `is_internal` staff notes ARE visible
-- under this policy, so the customer query builder always filters them out
-- (lib/queries/support.ts) — RLS is the tenancy wall, the query is the visibility filter.
-- Staff writes go through the RLS-bypassing service role, so this policy never needs to
-- permit staff.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['support_messages','support_case_attachments','support_case_reads']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (case_id IN (SELECT id FROM public.support_cases
                WHERE org_id = current_setting(''app.current_org'', true)::uuid
                  AND (coalesce(current_setting(''app.support_all'', true), '''') = ''true''
                       OR user_id = current_setting(''app.current_owner'', true)::uuid)))
         WITH CHECK (case_id IN (SELECT id FROM public.support_cases
                WHERE org_id = current_setting(''app.current_org'', true)::uuid
                  AND (coalesce(current_setting(''app.support_all'', true), '''') = ''true''
                       OR user_id = current_setting(''app.current_owner'', true)::uuid)))', tbl);
  END LOOP;
END $$;

-- The inbound support-email ledger (MAIL-S2 #7249): SERVICE-ROLE ONLY, like test_organization and
-- the platform tables. RLS on with NO app policy, and every grant revoked from the app role. A row
-- is an email as it arrived — sender, subject, SES verdicts — including `unmatched` mail from a
-- sender nobody has authenticated, so no customer request may read it, and the only writer is the
-- inbound route / reconcile sweep through getServiceDb(). It is not a child of support_cases for
-- tenancy: case_id is NULL until a case exists, and a customer sees the case, never the ledger.
ALTER TABLE public.support_inbound_emails ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.support_inbound_emails FROM alethia_app';
  END IF;
END $$;

-- SSE fan-out: notify listeners on every new thread message (one LISTEN conn per app
-- instance fans out). Payload carries ids only (8 KB cap); the stream route fetches the
-- row since its last seen id. Mirrors insert_job_log's job_logs notify.
CREATE OR REPLACE FUNCTION public.notify_support_message()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_notify('support_messages', json_build_object(
    'caseId', NEW.case_id,
    'messageId', NEW.id
  )::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS support_messages_notify ON public.support_messages;
CREATE TRIGGER support_messages_notify
  AFTER INSERT ON public.support_messages
  FOR EACH ROW EXECUTE FUNCTION public.notify_support_message();

-- The console's real-time bus, `support` topic (#6130; see emit_change above). A case the console
-- shows changed → ONE `alethia_change` notice carrying the case id, its org and its requester — no
-- subject, no body, no contact: identifiers only. lib/realtime/routing.ts delivers it to the
-- requester inside the case's org and to the org's `manage_support` holders, which is exactly who
-- the tiered support_cases policy above lets read it.
--
-- Triggered on the CASE, not on support_messages, and that is what keeps it to one hint per reply:
-- every PUBLIC reply — a customer's (app/server/actions/support.ts) or staff's (the admin app) —
-- bumps last_message_at/last_author_type on its case in the same transaction. An INTERNAL staff
-- note bumps nothing, so it emits nothing, and the customer never had anything to refetch.
-- tests/integration/realtime-notify-support.test.ts pins those, both ways.
CREATE OR REPLACE FUNCTION public.notify_support_case_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('support', OLD.id, OLD.org_id, OLD.user_id, NULL);
  ELSE
    PERFORM public.emit_change('support', NEW.id, NEW.org_id, NEW.user_id, NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- The column list is what the console renders of a case: the list row and the bell (status,
-- severity, subject, type, category, last_message_at, last_author_type) and the case view
-- (resolved_at, closed_at). Deliberately NOT listed: updated_at (moves with every write, so it
-- would turn a no-op into a hint), assigned_staff_id (an admin-app field the console never shows),
-- contact, context and abuse (not shown in the list or bell; a change there is the viewer's own),
-- and org_id/user_id (stamped on insert).
DROP TRIGGER IF EXISTS support_cases_notify_change_upd ON public.support_cases;
CREATE TRIGGER support_cases_notify_change_upd
  AFTER UPDATE ON public.support_cases
  FOR EACH ROW WHEN (
    (OLD.status, OLD.severity, OLD.subject, OLD.type, OLD.category, OLD.last_message_at,
     OLD.last_author_type, OLD.resolved_at, OLD.closed_at)
    IS DISTINCT FROM
    (NEW.status, NEW.severity, NEW.subject, NEW.type, NEW.category, NEW.last_message_at,
     NEW.last_author_type, NEW.resolved_at, NEW.closed_at)
  )
  EXECUTE FUNCTION public.notify_support_case_change();

DROP TRIGGER IF EXISTS support_cases_notify_change_insdel ON public.support_cases;
CREATE TRIGGER support_cases_notify_change_insdel
  AFTER INSERT OR DELETE ON public.support_cases
  FOR EACH ROW EXECUTE FUNCTION public.notify_support_case_change();

-- The console's real-time bus, `alerts` topic (#6125; see emit_change above). A change to what the
-- Alerts hub or the overview's Alerts card shows → ONE `alethia_change` notice carrying the row id
-- and its org: identifiers only — never a title, an event key or a channel destination, because a
-- delivery can describe a SECURITY event (an authz.* denial). lib/realtime/routing.ts delivers it
-- only to the org's members who may `view_alerts`, the decision every alerts read makes; there is
-- no RLS arm on these tables (they are read on the service connection under an explicit org_id
-- predicate), and no owner route.
CREATE OR REPLACE FUNCTION public.notify_alert_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('alerts', OLD.id, OLD.org_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('alerts', NEW.id, NEW.org_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- alert_rule_channels carries no org_id: it is resolved through the binding's rule, and the notice
-- names the RULE — the same payload the rule's own trigger sends, so a policy save (the rule update
-- plus the delete-and-reinsert of its bindings, in one transaction) collapses to one notice:
-- Postgres delivers identical payloads on one channel once per transaction. A binding removed by its
-- rule's own cascade finds no rule and emits nothing; the rule's DELETE already did. A binding
-- removed by its CHANNEL's cascade still finds its rule and notifies it.
CREATE OR REPLACE FUNCTION public.notify_alert_binding_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_rule uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.rule_id ELSE NEW.rule_id END;
  v_org uuid;
BEGIN
  SELECT org_id INTO v_org FROM public.alert_rules WHERE id = v_rule;
  IF v_org IS NOT NULL THEN
    PERFORM public.emit_change('alerts', v_rule, v_org, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- The UPDATE column lists are what the console renders of each row. Deliberately NOT listed:
-- updated_at and created_by everywhere (bookkeeping), org_id (stamped on insert); for deliveries,
-- next_attempt_at, max_attempts, dedupe_key and sent_at (the sweeper's own state — a send moves
-- status, which IS listed), and context/event_key/rule_id/channel_id (immutable once written, or
-- nulled only by a cascade the parent's own trigger reports). A channel's secret is compared only
-- for presence (`has_secret`): its ciphertext changes with nothing on screen.
DROP TRIGGER IF EXISTS alert_rules_notify_change_upd ON public.alert_rules;
CREATE TRIGGER alert_rules_notify_change_upd
  AFTER UPDATE ON public.alert_rules
  FOR EACH ROW WHEN (
    (OLD.name, OLD.description, OLD.event_patterns, OLD.match, OLD.severity, OLD.throttle_seconds,
     OLD.escalate, OLD.recipient, OLD.enabled)
    IS DISTINCT FROM
    (NEW.name, NEW.description, NEW.event_patterns, NEW.match, NEW.severity, NEW.throttle_seconds,
     NEW.escalate, NEW.recipient, NEW.enabled)
  )
  EXECUTE FUNCTION public.notify_alert_change();

DROP TRIGGER IF EXISTS alert_rules_notify_change_insdel ON public.alert_rules;
CREATE TRIGGER alert_rules_notify_change_insdel
  AFTER INSERT OR DELETE ON public.alert_rules
  FOR EACH ROW EXECUTE FUNCTION public.notify_alert_change();

DROP TRIGGER IF EXISTS alert_channels_notify_change_upd ON public.alert_channels;
CREATE TRIGGER alert_channels_notify_change_upd
  AFTER UPDATE ON public.alert_channels
  FOR EACH ROW WHEN (
    (OLD.type, OLD.name, OLD.config, OLD.secret IS NULL, OLD.enabled, OLD.is_verified,
     OLD.last_verified_at)
    IS DISTINCT FROM
    (NEW.type, NEW.name, NEW.config, NEW.secret IS NULL, NEW.enabled, NEW.is_verified,
     NEW.last_verified_at)
  )
  EXECUTE FUNCTION public.notify_alert_change();

DROP TRIGGER IF EXISTS alert_channels_notify_change_insdel ON public.alert_channels;
CREATE TRIGGER alert_channels_notify_change_insdel
  AFTER INSERT OR DELETE ON public.alert_channels
  FOR EACH ROW EXECUTE FUNCTION public.notify_alert_change();

DROP TRIGGER IF EXISTS alert_rule_channels_notify_change_upd ON public.alert_rule_channels;
CREATE TRIGGER alert_rule_channels_notify_change_upd
  AFTER UPDATE ON public.alert_rule_channels
  FOR EACH ROW WHEN (
    (OLD.rule_id, OLD.channel_id, OLD.min_severity) IS DISTINCT FROM
    (NEW.rule_id, NEW.channel_id, NEW.min_severity)
  )
  EXECUTE FUNCTION public.notify_alert_binding_change();

DROP TRIGGER IF EXISTS alert_rule_channels_notify_change_insdel ON public.alert_rule_channels;
CREATE TRIGGER alert_rule_channels_notify_change_insdel
  AFTER INSERT OR DELETE ON public.alert_rule_channels
  FOR EACH ROW EXECUTE FUNCTION public.notify_alert_binding_change();

-- Deliveries: the ledger shows status, attempts and the last error. A retry moves attempts and
-- last_error; a send moves status — one notice each, which the browser coalesces.
DROP TRIGGER IF EXISTS alert_deliveries_notify_change_upd ON public.alert_deliveries;
CREATE TRIGGER alert_deliveries_notify_change_upd
  AFTER UPDATE ON public.alert_deliveries
  FOR EACH ROW WHEN (
    (OLD.status, OLD.attempts, OLD.last_error) IS DISTINCT FROM
    (NEW.status, NEW.attempts, NEW.last_error)
  )
  EXECUTE FUNCTION public.notify_alert_change();

DROP TRIGGER IF EXISTS alert_deliveries_notify_change_insdel ON public.alert_deliveries;
CREATE TRIGGER alert_deliveries_notify_change_insdel
  AFTER INSERT OR DELETE ON public.alert_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.notify_alert_change();

-- Alerts (lib/alerts/lifecycle.ts): the Open now list and the bell render status, severity, the
-- event count, the latest time and the snooze. A bump moves events/last_at; a person's change moves
-- status; each is one notice. The context and the notified-at bookkeeping are not listed.
DROP TRIGGER IF EXISTS alerts_notify_change_upd ON public.alerts;
CREATE TRIGGER alerts_notify_change_upd
  AFTER UPDATE ON public.alerts
  FOR EACH ROW WHEN (
    (OLD.status, OLD.severity, OLD.title, OLD.events, OLD.last_at, OLD.snoozed_until)
    IS DISTINCT FROM
    (NEW.status, NEW.severity, NEW.title, NEW.events, NEW.last_at, NEW.snoozed_until)
  )
  EXECUTE FUNCTION public.notify_alert_change();

DROP TRIGGER IF EXISTS alerts_notify_change_insdel ON public.alerts;
CREATE TRIGGER alerts_notify_change_insdel
  AFTER INSERT OR DELETE ON public.alerts
  FOR EACH ROW EXECUTE FUNCTION public.notify_alert_change();

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_select ON public.audit_log;
CREATE POLICY audit_select ON public.audit_log FOR SELECT
  USING (project_id IN (SELECT id FROM public.projects
    WHERE user_id = current_setting('app.current_owner', true)::uuid
       OR org_id = current_setting('app.current_org', true)::uuid));
-- Append-only INSERT for the app role (e.g. createProject's CREATED entry), scoped to owned
-- projects so the write stays inside the same withOwnerScope transaction. No UPDATE/DELETE policy
-- → audit rows are immutable from the app role.
DROP POLICY IF EXISTS audit_insert ON public.audit_log;
CREATE POLICY audit_insert ON public.audit_log FOR INSERT
  WITH CHECK (project_id IN (SELECT id FROM public.projects
    WHERE user_id = current_setting('app.current_owner', true)::uuid
       OR org_id = current_setting('app.current_org', true)::uuid));

-- profiles: owner = id (CLI/service writes bypass via service role).
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS profile_self ON public.profiles;
CREATE POLICY profile_self ON public.profiles FOR ALL
  USING (id = current_setting('app.current_owner', true)::uuid)
  WITH CHECK (id = current_setting('app.current_owner', true)::uuid);

-- pending_org_setups (#5445): a paid create-a-team setup is its payer's alone. Owner-only — no org
-- arm: the row is written before the organization exists, and must not become readable by that
-- organization's other members once it does. The server actions reach it through getServiceDb and
-- filter on the actor's own id; this policy is the backstop for any app-role read.
ALTER TABLE public.pending_org_setups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pending_org_setup_owner ON public.pending_org_setups;
CREATE POLICY pending_org_setup_owner ON public.pending_org_setups FOR ALL
  USING (user_id = current_setting('app.current_owner', true)::uuid)
  WITH CHECK (user_id = current_setting('app.current_owner', true)::uuid);

-- purchase_leases (ADR 0002 §4.4, #5741): the create-a-team purchase lease. SERVICE-ROLE ONLY — RLS
-- enabled with NO app policy denies the app role outright (the cli_logins idiom below). A lease names
-- no tenant and nothing in it is a user's to see; an app-role write could block, or steal, another
-- user's purchase. Only lib/billing/purchase-lease.ts touches it, through getServiceDb().
ALTER TABLE public.purchase_leases ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.purchase_leases FROM alethia_app';
  END IF;
END $$;

-- payment_holds (ADR 0002 §4.1, #5755): one row per create-a-team subscription not yet proven settled.
-- SERVICE-ROLE ONLY — RLS enabled with NO app policy, the purchase_leases idiom above. A hold is about
-- money: an app-role write could release another user's hold or move its state, and an app-role read
-- would show one payer's Stripe ids to another. Only lib/billing/payment-holds/store.ts touches it,
-- through getServiceDb().
ALTER TABLE public.payment_holds ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.payment_holds FROM alethia_app';
  END IF;
END $$;

-- Gifted plan time (#7984): plan_gift, guest_pass, guest_pass_redeemer, plan_credit and
-- plan_credit_event. SERVICE-ROLE ONLY — RLS enabled with NO app policy, the purchase_leases idiom
-- above. They hold code hashes, staff's private notes and the once-per-person redeemer keys; an
-- app-role read would let one tenant see another's gift or who redeemed a pass, and an app-role write
-- could mint plan time. Only lib/gifts/ touches them, through getServiceDb().
ALTER TABLE public.plan_gift ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_pass ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_pass_redeemer ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_credit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_credit_event ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.plan_gift, public.guest_pass, public.guest_pass_redeemer, public.plan_credit, public.plan_credit_event FROM alethia_app';
  END IF;
END $$;

-- Enterprise requests (#8079) and activations (#8081): enterprise_lead, enterprise_activation and
-- enterprise_event. SERVICE-ROLE ONLY, the same idiom as the gift tables above. A lead names a person,
-- their address and their company, and who at Alethia owns it; an activation carries an org's billing
-- details, VAT number and order form; an app-role read would let one tenant read another's, and an
-- app-role write could put Enterprise on an org. Only lib/enterprise-plan/ touches them, through
-- getServiceDb().
ALTER TABLE public.enterprise_lead ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_activation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_event ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.enterprise_lead, public.enterprise_activation, public.enterprise_event FROM alethia_app';
  END IF;
END $$;

-- The editions wave's identity tables (EDN-S3, #6891; spec editions-identity-schema.md §8):
-- org_sign_in_policy, user_second_factor, the idp_* group-mapping tables, audit_stream_destination,
-- the @better-auth/passkey `passkey` table and the ten @better-auth/scim plugin tables. SERVICE-ROLE
-- ONLY (spec §9.1 Q2), the enterprise-table idiom above: RLS enabled with NO app policy and every
-- app-role grant revoked. They hold an org's sign-in and provisioning policy, users' sealed TOTP
-- seeds, recovery-code hashes and passkey public keys, SCIM credential digests and provisioned
-- identities, and an audit destination's sealed secret; an app-role read would show one tenant
-- another's, and an app-role write could weaken an org's policy or mint a credential. Only the
-- enterprise modules (ee/src/{enforced-sso,group-mapping,scim,audit-stream,session-policy}/) and
-- Better Auth's plugins touch them, through getServiceDb(). Inert in community: nothing writes them.
ALTER TABLE public.org_sign_in_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_second_factor ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idp_claim_group ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idp_claim_group_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idp_claim_value_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idp_group_mapping ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idp_managed_member_role ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_stream_destination ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.passkey ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_managed_connection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_managed_credential ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_managed_connection_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_connection_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_identity_tombstone ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_subject ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_user ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_projection_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_group ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scim_group_member ENABLE ROW LEVEL SECURITY;
-- scim_connection_profile (EDN-E7-UI, #8652 Q1): a SCIM connection's name and auth mode, written by
-- the console's create action and read by the SCIM reads, both through getServiceDb(). Same idiom.
ALTER TABLE public.scim_connection_profile ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.org_sign_in_policy, public.user_second_factor, public.idp_claim_group,'
      ' public.idp_claim_group_member, public.idp_claim_value_seen, public.idp_group_mapping, public.idp_managed_member_role,'
      ' public.audit_stream_destination, public.passkey, public.scim_managed_connection,'
      ' public.scim_managed_credential, public.scim_managed_connection_event, public.scim_connection_binding,'
      ' public.scim_identity_tombstone, public.scim_subject, public.scim_user, public.scim_projection_grant,'
      ' public.scim_group, public.scim_group_member, public.scim_connection_profile FROM alethia_app';
  END IF;
END $$;

-- cli_logins: service-role only — RLS enabled with no app policy denies the app role.
ALTER TABLE public.cli_logins ENABLE ROW LEVEL SECURITY;

-- runner_usage_sessions: platform billing data — service-role only (RLS enabled
-- with no app policy denies the app role; access via getServiceDb + the SECURITY
-- DEFINER session functions).
ALTER TABLE public.runner_usage_sessions ENABLE ROW LEVEL SECURITY;

-- ── Contract formation and consumer rights (#2372) ────────────────────────────────
-- legal_acceptance and commerce_order are EVIDENCE of what a person agreed to. They are
-- written only by the server actions through getServiceDb, and read only by those same
-- actions and by a future export/erasure path — never by a request-scoped app-role query.
--
-- So: RLS enabled with NO app policy, which denies the app role outright. That is a
-- stronger position than an owner-scoped policy would be, and it is the correct one here
-- for a reason specific to these tables: an owner-scoped policy would let a compromised
-- app-role session UPDATE its own acceptance rows, and a record the subject can rewrite is
-- not evidence of anything. Same reasoning as runner_usage_sessions above.
--
-- Erasure (#2373) will reach them through a service-role path that records WHAT it erased,
-- because the acceptance underpinning a live contract is retained on a legal-obligation
-- basis rather than deleted on request.
ALTER TABLE public.legal_acceptance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commerce_order ENABLE ROW LEVEL SECURITY;

-- ── Early Access grant requests (#7321) ───────────────────────────────────────────
-- early_access_request is ORG-BOUNDED, the projects/jobs arm: a row is reachable from the org it
-- belongs to (organization_id = current_org) and from the caller's personal org
-- (organization_id = current_owner), never by who filed it. The app role may SELECT and INSERT
-- only, and an app-role INSERT must be a bare `open` request with no VIES fields. There is
-- deliberately no UPDATE or DELETE policy: the status, the staff decision and the VIES verdict are
-- written by the service role (the console's VIES check, the admin app's grant), so an app-role
-- session cannot file a request as already granted, forge a VIES verdict, or rewrite either later.
-- (A decided row also needs decided_at/decided_by_email, which the decision_shape check ties to
-- status, so status = 'open' here keeps the decision columns empty too.)
ALTER TABLE public.early_access_request ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS early_access_request_select ON public.early_access_request;
CREATE POLICY early_access_request_select ON public.early_access_request FOR SELECT
  USING (organization_id = current_setting('app.current_org', true)::uuid
         OR organization_id = current_setting('app.current_owner', true)::uuid);
DROP POLICY IF EXISTS early_access_request_insert ON public.early_access_request;
CREATE POLICY early_access_request_insert ON public.early_access_request FOR INSERT
  WITH CHECK ((organization_id = current_setting('app.current_org', true)::uuid
               OR organization_id = current_setting('app.current_owner', true)::uuid)
              AND status = 'open'
              AND vies_valid IS NULL AND vies_name IS NULL AND vies_address IS NULL
              AND vies_request_id IS NULL AND vies_checked_at IS NULL);

-- ── Paddle Billing mirrors (L1) ──────────────────────────────────────────────────
-- paddle_transaction (the Paddle transaction mirror) and usage_charge (the overage ledger) are
-- written ONLY by the service role (the Paddle webhook, the overage sweeper), which bypasses RLS.
-- A member may READ their own org's rows — the billing page lists them — and nothing else: an
-- org-scoped SELECT policy (current_org, or current_owner for a personal org, as early_access_request
-- above) and deliberately NO insert/update/delete policy, so an app-role session can neither forge a
-- paid transaction nor rewrite or erase a charge it owes.
ALTER TABLE public.paddle_transaction ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS paddle_transaction_select ON public.paddle_transaction;
CREATE POLICY paddle_transaction_select ON public.paddle_transaction FOR SELECT
  USING (organization_id = current_setting('app.current_org', true)::uuid
         OR organization_id = current_setting('app.current_owner', true)::uuid);

ALTER TABLE public.usage_charge ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS usage_charge_select ON public.usage_charge;
CREATE POLICY usage_charge_select ON public.usage_charge FOR SELECT
  USING (organization_id = current_setting('app.current_org', true)::uuid
         OR organization_id = current_setting('app.current_owner', true)::uuid);

-- ── Privacy operations (#2373) ────────────────────────────────────────────────────
-- privacy_case / privacy_case_event / privacy_erasure_tombstone hold the record of who
-- exercised a right and what was done about it. Service-role only: RLS enabled with NO
-- app policy denies the app role outright.
--
-- That is stricter than owner-scoping, and deliberately so for a reason specific to these
-- tables. A privacy case may concern a person who is in NO organization, or one who has
-- left; an owner-scoped policy would either leak those rows to whichever tenant last held
-- them, or hide a person's own case from the only path that can answer it. Neither is
-- acceptable, so the app role reads none of it and every access goes through the reviewed
-- server actions.
ALTER TABLE public.privacy_case ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_case_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_erasure_tombstone ENABLE ROW LEVEL SECURITY;

-- privacy_case_event is APPEND-ONLY, absolutely.
--
-- Unlike authz_activity_log there is no legitimate deleter: the ledger is the evidence that
-- a legal process was followed, and it has no retention window to prune against — a case's
-- history outlives the data the case was about, precisely so the erasure can be proven
-- afterwards. So UPDATE, DELETE and TRUNCATE are all rejected, with no GC escape hatch.
-- Rows go when the case does, by the ON DELETE CASCADE from privacy_case, which is a
-- deliberate act on the parent rather than an edit to the history.
CREATE OR REPLACE FUNCTION public.privacy_case_event_worm()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    'privacy_case_event is append-only: % is not permitted. The ledger is the evidence that a data-subject request was handled lawfully; an editable history evidences nothing.', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS privacy_case_event_no_mutate ON public.privacy_case_event;
CREATE TRIGGER privacy_case_event_no_mutate
  BEFORE UPDATE OR DELETE ON public.privacy_case_event
  FOR EACH ROW EXECUTE FUNCTION public.privacy_case_event_worm();

DROP TRIGGER IF EXISTS privacy_case_event_no_truncate ON public.privacy_case_event;
CREATE TRIGGER privacy_case_event_no_truncate
  BEFORE TRUNCATE ON public.privacy_case_event
  FOR EACH STATEMENT EXECUTE FUNCTION public.privacy_case_event_worm();

-- The tombstone is the thing left behind. It must survive the erasure it records, so it is
-- append-only too — and it carries no personal data (the identifier is a SHA-256), which is
-- what makes keeping it forever the safe choice rather than the risky one.
CREATE OR REPLACE FUNCTION public.privacy_tombstone_worm()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- One field is legitimately mutable: replayed_at, stamped when a restore re-applies the
  -- erasure. Everything else about a tombstone is history.
  IF TG_OP = 'UPDATE'
     AND NEW.subject_email_sha256 IS NOT DISTINCT FROM OLD.subject_email_sha256
     AND NEW.erased_user_id       IS NOT DISTINCT FROM OLD.erased_user_id
     AND NEW.case_reference       IS NOT DISTINCT FROM OLD.case_reference
     AND NEW.erased_at            IS NOT DISTINCT FROM OLD.erased_at
     AND NEW.scope::text          IS NOT DISTINCT FROM OLD.scope::text THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'privacy_erasure_tombstone is append-only except for replayed_at: % is not permitted. A tombstone that can be removed lets a backup restore silently reinstate erased data.', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS privacy_tombstone_no_mutate ON public.privacy_erasure_tombstone;
CREATE TRIGGER privacy_tombstone_no_mutate
  BEFORE UPDATE OR DELETE ON public.privacy_erasure_tombstone
  FOR EACH ROW EXECUTE FUNCTION public.privacy_tombstone_worm();

DROP TRIGGER IF EXISTS privacy_tombstone_no_truncate ON public.privacy_erasure_tombstone;
CREATE TRIGGER privacy_tombstone_no_truncate
  BEFORE TRUNCATE ON public.privacy_erasure_tombstone
  FOR EACH STATEMENT EXECUTE FUNCTION public.privacy_tombstone_worm();

-- ── The Bulgarian фактура (#7367, INV-S) ──────────────────────────────────────────
-- factura_series is the gap-free number counter and factura the issued documents; the design is in
-- lib/db/schema/factura.ts. Four things are enforced here, and each is what makes the series legal
-- rather than conventional (Art. 114(1), point 2 and Art. 121(1) ЗДДС):
--
--  1. READS. factura is ORG-BOUNDED for reads, the early_access_request arm: a row is visible from
--     the org it was issued to (organization_id = current_org) and from the personal org
--     (organization_id = current_owner). factura_series names no tenant and is read by nobody but
--     the issuer. A manual document with no organization (L6b: the monthly фактура to Paddle) has
--     organization_id NULL, which equals nothing, so no app-role session can read it: the operator
--     reads it through the service role alone.
--  2. WRITES. Service role only, on both tables: RLS with no write policy, and the app role's write
--     grants revoked (the payment_holds idiom), so an app-role session cannot take a number, issue a
--     document or attach a PDF.
--  3. IMMUTABILITY. An issued factura row cannot be updated, deleted or truncated, by any role. The
--     one write admitted is attaching the PDF once: pdf_key and pdf_sha256 from NULL to a value, with
--     every other column unchanged. The comparison is over the whole row minus those two columns, so
--     a column added later is immutable by default rather than by someone remembering to list it.
--  4. NO GAPS. The counter only moves by one, cannot be deleted, and a CONSTRAINT TRIGGER checks at
--     COMMIT that the number it moved to belongs to a factura row. A transaction that takes a number
--     and does not issue the document therefore cannot commit, and one that rolls back returns the
--     number. (A SEQUENCE would not do: nextval is not transactional.)
--
-- What the app role cannot do is turn these off: DISABLE TRIGGER needs table ownership and
-- session_replication_role needs superuser.
ALTER TABLE public.factura ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.factura_series ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS factura_select ON public.factura;
CREATE POLICY factura_select ON public.factura FOR SELECT
  USING (organization_id = current_setting('app.current_org', true)::uuid
         OR organization_id = current_setting('app.current_owner', true)::uuid);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.factura FROM alethia_app';
    EXECUTE 'REVOKE ALL ON public.factura_series FROM alethia_app';
  END IF;
END $$;

-- The one series the console issues from, starting before 0000000001. ON CONFLICT keeps a re-run of
-- this file from touching a counter that has moved.
INSERT INTO public.factura_series (id, last_number) VALUES ('BG', 0) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.factura_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE'
     AND OLD.pdf_key IS NULL AND OLD.pdf_sha256 IS NULL
     AND NEW.pdf_key IS NOT NULL AND NEW.pdf_sha256 IS NOT NULL
     AND (to_jsonb(NEW) - 'pdf_key' - 'pdf_sha256') = (to_jsonb(OLD) - 'pdf_key' - 'pdf_sha256') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'factura is issued and immutable: % is not permitted. The only write an issued фактура admits is attaching its PDF once; a correction is a credit note.', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS factura_no_mutate ON public.factura;
CREATE TRIGGER factura_no_mutate
  BEFORE UPDATE OR DELETE ON public.factura
  FOR EACH ROW EXECUTE FUNCTION public.factura_immutable();

DROP TRIGGER IF EXISTS factura_no_truncate ON public.factura;
CREATE TRIGGER factura_no_truncate
  BEFORE TRUNCATE ON public.factura
  FOR EACH STATEMENT EXECUTE FUNCTION public.factura_immutable();

-- The counter moves forward by exactly one (an UPDATE that only touches updated_at is allowed), and
-- is never deleted or truncated: a counter that can go back reissues a number, and one that can
-- jump leaves a gap.
CREATE OR REPLACE FUNCTION public.factura_series_forward_only()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE'
     AND NEW.id = OLD.id
     AND NEW.last_number IN (OLD.last_number, OLD.last_number + 1) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'factura_series moves forward by one only: % is not permitted. A number taken out of order leaves a gap or reissues a number (Art. 114(1), point 2 ЗДДС).', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS factura_series_no_rewind ON public.factura_series;
CREATE TRIGGER factura_series_no_rewind
  BEFORE UPDATE OR DELETE ON public.factura_series
  FOR EACH ROW EXECUTE FUNCTION public.factura_series_forward_only();

DROP TRIGGER IF EXISTS factura_series_no_truncate ON public.factura_series;
CREATE TRIGGER factura_series_no_truncate
  BEFORE TRUNCATE ON public.factura_series
  FOR EACH STATEMENT EXECUTE FUNCTION public.factura_series_forward_only();

-- At COMMIT, the number the counter moved to must be on a factura row. Deferred, because the issuer
-- takes the number first and inserts the document second, inside one transaction.
CREATE OR REPLACE FUNCTION public.factura_series_number_used()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.last_number > OLD.last_number AND NOT EXISTS (
    SELECT 1 FROM public.factura WHERE number = lpad(NEW.last_number::text, 10, '0')
  ) THEN
    RAISE EXCEPTION
      'factura_series %: number % was taken but no factura was issued with it. Take the number and insert the document in one transaction.',
      NEW.id, lpad(NEW.last_number::text, 10, '0')
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS factura_series_number_used_check ON public.factura_series;
CREATE CONSTRAINT TRIGGER factura_series_number_used_check
  AFTER UPDATE OF last_number ON public.factura_series
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.factura_series_number_used();

-- ── Retained order and payment records (#9138, Наредба Н-18 Прил. 29 т. 2) ───────────
-- invoice (the mirrored paid Stripe invoice) and commerce_order (the order placed for it) are the
-- e-shop's order and payment record. The фактура above is fixed; these are the record behind it, and
-- Прил. 29 т. 2 asks the software to keep that record complete and intact. The model is the one
-- Stripe uses for its own ledger: a finalized invoice is never edited (a correction is a credit
-- note), deleting a customer leaves its invoices in place, and each status change is an event.
-- Enforced here, for every role, because the service role writes both tables and bypasses RLS:
--
--  1. RETENTION. Neither table has a foreign key to organization (lib/db/schema/invoices.ts,
--     legal.ts), so deleting an organization leaves its rows. An INSERT must still name an existing
--     organization: retained_record_org_exists() is the write half of the dropped foreign key, and
--     takes the same KEY SHARE lock the foreign key took, so the organization cannot be deleted under
--     a concurrent insert. Neither table admits DELETE or TRUNCATE.
--  2. FIXED ONCE PAID. Every invoice row is money that moved. Its whole row is fixed EXCEPT a named
--     list of lifecycle columns, so a column added later is fixed by default rather than by someone
--     remembering to list it (the factura idiom). A second list is WRITE-ONCE: NULL to a value, then
--     fixed (the фактура number, the recipient and tax snapshot written after the mirror). commerce_order
--     is fixed the same way: its order-time terms never change; its cancellation and withdrawal
--     outcomes stay writable, and its provider ids are write-once.
--  3. A FORWARD-ONLY STATUS, RECORDED. invoice.status moves paid → refunded → void or paid → void,
--     never back (lib/billing/invoices.ts INVOICE_STATUS_FROM is the same map). Every status a row
--     holds is written to invoice_status_event by a trigger in the same transaction; that table is
--     append-only, written only from that trigger, and read by the service role alone.
--
-- What no role can do from the application is switch these off: DISABLE TRIGGER needs table
-- ownership and session_replication_role needs superuser. The integration suite's cleanup is the
-- one deliberate user of the latter (tests/integration/db.ts, purgeRetainedRows).

CREATE OR REPLACE FUNCTION public.retained_record_org_exists()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.organization WHERE id = NEW.organization_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '% names organization %, which does not exist', TG_TABLE_NAME, NEW.organization_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Refuses an UPDATE that changes a fixed column, or a write-once column already set. The two lists
-- are the only columns an UPDATE may touch; every other column is compared whole-row.
CREATE OR REPLACE FUNCTION public.retained_record_check_update(
  o jsonb, n jsonb, mutable text[], write_once text[]
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  changed text;
BEGIN
  SELECT string_agg(e.key, ', ' ORDER BY e.key) INTO changed
    FROM jsonb_each(n - mutable - write_once) e
   WHERE e.value IS DISTINCT FROM (o - mutable - write_once) -> e.key;
  IF changed IS NULL THEN
    SELECT string_agg(w, ', ' ORDER BY w) INTO changed
      FROM unnest(write_once) w
     WHERE o -> w IS NOT NULL AND o -> w <> 'null'::jsonb AND (n -> w) IS DISTINCT FROM (o -> w);
  END IF;
  IF changed IS NOT NULL THEN
    RAISE EXCEPTION 'is a retained record and % cannot be changed once written', changed
      USING ERRCODE = 'restrict_violation';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.invoice_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE' THEN
    BEGIN
      PERFORM public.retained_record_check_update(
        to_jsonb(OLD), to_jsonb(NEW),
        ARRAY['status', 'factura_status', 'factura_alerted_at', 'vies_recheck', 'pdf_key',
              'hosted_invoice_url', 'description', 'period_start', 'period_end', 'updated_at'],
        ARRAY['number', 'customer_country', 'customer_state', 'payer_capacity', 'vat_id_given',
              'amount_eur_minor', 'eur_rate', 'eur_rate_source']);
    EXCEPTION WHEN restrict_violation THEN
      RAISE EXCEPTION 'invoice % %. A paid invoice is corrected by a credit note, never rewritten.',
        OLD.stripe_invoice_id, SQLERRM USING ERRCODE = 'restrict_violation';
    END;
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT ((OLD.status = 'paid' AND NEW.status IN ('refunded', 'void'))
                OR (OLD.status = 'refunded' AND NEW.status = 'void')) THEN
      RAISE EXCEPTION 'invoice %: status % → % is not permitted. A paid invoice''s status only moves forward: paid → refunded → void.',
        OLD.stripe_invoice_id, OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'invoice is a retained payment record: % is not permitted. It is kept for the accounting period, whatever happens to its organization.', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_order_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE' THEN
    BEGIN
      PERFORM public.retained_record_check_update(
        to_jsonb(OLD), to_jsonb(NEW),
        ARRAY['state', 'withdrawn_at', 'withdrawal_retained_minor_units', 'withdrawal_refund_minor_units',
              'cancelled_at', 'access_ends_at', 'updated_at'],
        ARRAY['stripe_subscription_id', 'stripe_payment_intent_id', 'paddle_transaction_id',
              'paddle_subscription_id', 'paddle_deferred_price_id']);
    EXCEPTION WHEN restrict_violation THEN
      RAISE EXCEPTION 'commerce_order % %. The terms an order was placed on are never rewritten.',
        OLD.id, SQLERRM USING ERRCODE = 'restrict_violation';
    END;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'commerce_order is a retained order record: % is not permitted. It is kept for the accounting period, whatever happens to its organization.', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Records the status an invoice was mirrored with, and every change after. SECURITY DEFINER so the
-- write reaches the service-only history table whichever role changed the invoice; changed_by
-- defaults to session_user, which a definer function does not change, so it names the caller.
CREATE OR REPLACE FUNCTION public.invoice_record_status()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.invoice_status_event (invoice_id, from_status, to_status)
  VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status);
  RETURN NULL;
END;
$$;

-- invoice_status_event is written only from invoice_record_status() (a direct INSERT runs at trigger
-- depth 1, one from inside the invoice trigger at 2) and never changed.
CREATE OR REPLACE FUNCTION public.invoice_status_event_worm()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'INSERT' AND pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'invoice_status_event is append-only and written by the invoice trigger alone: % is not permitted.', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS invoice_org_exists ON public.invoice;
CREATE TRIGGER invoice_org_exists
  BEFORE INSERT ON public.invoice
  FOR EACH ROW EXECUTE FUNCTION public.retained_record_org_exists();

DROP TRIGGER IF EXISTS invoice_no_mutate ON public.invoice;
CREATE TRIGGER invoice_no_mutate
  BEFORE UPDATE OR DELETE ON public.invoice
  FOR EACH ROW EXECUTE FUNCTION public.invoice_immutable();

DROP TRIGGER IF EXISTS invoice_no_truncate ON public.invoice;
CREATE TRIGGER invoice_no_truncate
  BEFORE TRUNCATE ON public.invoice
  FOR EACH STATEMENT EXECUTE FUNCTION public.invoice_immutable();

DROP TRIGGER IF EXISTS invoice_status_recorded_ins ON public.invoice;
CREATE TRIGGER invoice_status_recorded_ins
  AFTER INSERT ON public.invoice
  FOR EACH ROW EXECUTE FUNCTION public.invoice_record_status();

DROP TRIGGER IF EXISTS invoice_status_recorded_upd ON public.invoice;
CREATE TRIGGER invoice_status_recorded_upd
  AFTER UPDATE OF status ON public.invoice
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.invoice_record_status();

DROP TRIGGER IF EXISTS commerce_order_org_exists ON public.commerce_order;
CREATE TRIGGER commerce_order_org_exists
  BEFORE INSERT ON public.commerce_order
  FOR EACH ROW EXECUTE FUNCTION public.retained_record_org_exists();

DROP TRIGGER IF EXISTS commerce_order_no_mutate ON public.commerce_order;
CREATE TRIGGER commerce_order_no_mutate
  BEFORE UPDATE OR DELETE ON public.commerce_order
  FOR EACH ROW EXECUTE FUNCTION public.commerce_order_immutable();

DROP TRIGGER IF EXISTS commerce_order_no_truncate ON public.commerce_order;
CREATE TRIGGER commerce_order_no_truncate
  BEFORE TRUNCATE ON public.commerce_order
  FOR EACH STATEMENT EXECUTE FUNCTION public.commerce_order_immutable();

-- The history starts with the rows mirrored before it existed: one row each, the status the invoice
-- holds now, dated when it was paid. Runs before the WORM trigger is (re)created, so the one write
-- this file makes directly is admitted, and is a no-op on every later run.
DROP TRIGGER IF EXISTS invoice_status_event_no_mutate ON public.invoice_status_event;
INSERT INTO public.invoice_status_event (invoice_id, from_status, to_status, changed_at, changed_by)
SELECT i.id, NULL, i.status, coalesce(i.paid_at, i.created_at), 'backfill:#9138'
  FROM public.invoice i
 WHERE NOT EXISTS (SELECT 1 FROM public.invoice_status_event e WHERE e.invoice_id = i.id);
CREATE TRIGGER invoice_status_event_no_mutate
  BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_status_event
  FOR EACH ROW EXECUTE FUNCTION public.invoice_status_event_worm();

DROP TRIGGER IF EXISTS invoice_status_event_no_truncate ON public.invoice_status_event;
CREATE TRIGGER invoice_status_event_no_truncate
  BEFORE TRUNCATE ON public.invoice_status_event
  FOR EACH STATEMENT EXECUTE FUNCTION public.invoice_status_event_worm();

-- Reads and writes. invoice is read by the console through the service role, scoped by org in the
-- query (lib/billing/invoices.ts, lib/queries/billing.ts); the app role keeps no write on it.
-- invoice_status_event is service-role only: RLS with no policy, and no grant to the app role.
ALTER TABLE public.invoice_status_event ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.invoice FROM alethia_app';
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.commerce_order FROM alethia_app';
    EXECUTE 'REVOKE ALL ON public.invoice_status_event FROM alethia_app';
  END IF;
END $$;

-- ── The operator of a manual фактура (#9137, Наредба Н-18 Прил. 29 т. 7) ───────────────────────
-- A manual фактура or credit note (lib/billing/factura/manual.ts) is issued by a named operator, verified
-- from a Cloudflare Access token (lib/billing/operator-identity). The issuer writes a platform_audit
-- `result` row naming the operator, with the document number in input.invoiceRef, in the SAME
-- transaction that takes the number. This checks at COMMIT that the row is there, so a manual document
-- with no operator cannot exist, whichever code path or role inserted it. platform_audit is append-only
-- (platform_audit_immutable, further down), so the record cannot be changed afterwards either. Stripe documents
-- are issued by the webhook, not by a person, and are not checked.
CREATE OR REPLACE FUNCTION public.factura_manual_has_operator()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.platform_audit a
     WHERE a.action = CASE NEW.kind WHEN 'credit_note' THEN 'issue_manual_credit_note' ELSE 'issue_manual_factura' END
       AND a.phase = 'result' AND a.outcome = 'ok'
       AND a.input ->> 'invoiceRef' = NEW.number
  ) THEN
    RAISE EXCEPTION
      'factura %: a manual document is issued by a named operator, and no platform_audit row names one. Issue it through factura:issue-manual with a verified operator.',
      NEW.number USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS factura_manual_operator_check ON public.factura;
CREATE CONSTRAINT TRIGGER factura_manual_operator_check
  AFTER INSERT ON public.factura
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.source = 'manual')
  EXECUTE FUNCTION public.factura_manual_has_operator();

-- Public catalogs: readable by anyone; writes only via service role.
ALTER TABLE public.connectors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS connectors_read ON public.connectors;
CREATE POLICY connectors_read ON public.connectors FOR SELECT USING (true);
ALTER TABLE public.runner_releases ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS runner_releases_read ON public.runner_releases;
CREATE POLICY runner_releases_read ON public.runner_releases FOR SELECT USING (true);

-- One-time backfill for the post-signup /onboarding gate: mark every user that
-- predates the onboarding flow as already onboarded, so only brand-new signups
-- (created after the cutoff, onboarding_completed_at = NULL) are routed through
-- /onboarding. Cutoff-guarded so this is safe to re-run on every migrate and never
-- touches accounts created after the feature shipped.
UPDATE public."user"
   SET onboarding_completed_at = created_at
 WHERE onboarding_completed_at IS NULL
   AND created_at < TIMESTAMPTZ '2026-06-25 00:00:00+00';

-- Self-heal cloud_identities.status from the legacy is_verified flag (status shipped
-- in 0035). Idempotent: only verified rows still marked anything other than connected.
UPDATE public.cloud_identities
   SET status = 'connected'
 WHERE is_verified = true AND status <> 'connected';

-- ── Structured resource classification (Workstream B) ──────────────────────────────
-- classification_dimension is an "owned" table (has an author, created_by); its coarse
-- tenancy org_id is backfilled from created_by the same way set_org_id backfills owned
-- tables from user_id (community: org_id = author = personal org). The server actions
-- always set org_id explicitly (real orgs), so this trigger is the community fall-back.
CREATE OR REPLACE FUNCTION public.classification_set_org_id()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.org_id IS NULL THEN NEW.org_id = NEW.created_by; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS classification_dimension_set_org_id ON public.classification_dimension;
CREATE TRIGGER classification_dimension_set_org_id BEFORE INSERT ON public.classification_dimension
  FOR EACH ROW EXECUTE FUNCTION public.classification_set_org_id();
UPDATE public.classification_dimension SET org_id = created_by WHERE org_id IS NULL;

-- Dimensions: coarse org-isolation owner_all (org_id = current_org). No per-user column —
-- classification is org-wide taxonomy, so the blast wall is purely org-scoped; the PDP
-- (org:view / org:edit in the server actions) is the fine-grained gate.
ALTER TABLE public.classification_dimension ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_all ON public.classification_dimension;
CREATE POLICY owner_all ON public.classification_dimension FOR ALL
  USING (org_id = current_setting('app.current_org', true)::uuid)
  WITH CHECK (org_id = current_setting('app.current_org', true)::uuid);

-- Values + assignments: child tables whose tenancy flows through the parent dimension
-- (mirrors the project child-table pattern that scopes via public.projects). org_id is
-- also stored denormalized (indexed) but the RLS wall is the parent membership.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['classification_value','classification_assignment']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY owner_all ON public.%I FOR ALL
         USING (dimension_id IN (SELECT id FROM public.classification_dimension
                WHERE org_id = current_setting(''app.current_org'', true)::uuid))
         WITH CHECK (dimension_id IN (SELECT id FROM public.classification_dimension
                WHERE org_id = current_setting(''app.current_org'', true)::uuid))', tbl);
  END LOOP;
END $$;

-- ============================================================================
-- E0 tofu-state HTTP-backend locking
-- ----------------------------------------------------------------------------
-- Advisory locks for the console tofu-state proxy (see lib/db/schema/tofu-state.ts).
-- acquire steals only an EXPIRED lock; a steal rotates lock_id + bumps generation, so a
-- slow writer's stale ?ID= is rejected by validate_tofu_state_lock (fencing) → no lost update.
-- SECURITY DEFINER: the service role calls these from runner-authed routes; no direct client access.

DROP FUNCTION IF EXISTS public.acquire_tofu_state_lock(TEXT, TEXT, UUID, JSONB, INT);
CREATE OR REPLACE FUNCTION public.acquire_tofu_state_lock(
    p_state_key TEXT, p_lock_id TEXT, p_job_id UUID, p_info JSONB, p_ttl_seconds INT
) RETURNS TABLE(acquired BOOLEAN, holder JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    INSERT INTO public.tofu_state_locks (state_key, lock_id, generation, job_id, info, locked_at, expires_at)
    VALUES (p_state_key, p_lock_id, 1, p_job_id, p_info, now(), now() + make_interval(secs => p_ttl_seconds))
    ON CONFLICT (state_key) DO UPDATE
        SET lock_id = EXCLUDED.lock_id,
            generation = public.tofu_state_locks.generation + 1,
            job_id = EXCLUDED.job_id,
            info = EXCLUDED.info,
            locked_at = now(),
            expires_at = EXCLUDED.expires_at
        WHERE public.tofu_state_locks.expires_at < now();
    IF FOUND THEN
        acquired := TRUE; holder := NULL; RETURN NEXT; RETURN;
    END IF;
    -- Upsert affected no row → a live lock is held by someone else; report the current holder.
    SELECT FALSE, l.info INTO acquired, holder FROM public.tofu_state_locks l WHERE l.state_key = p_state_key;
    IF NOT FOUND THEN acquired := FALSE; holder := NULL; END IF;
    RETURN NEXT;
END;
$$;

DROP FUNCTION IF EXISTS public.release_tofu_state_lock(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.release_tofu_state_lock(p_state_key TEXT, p_lock_id TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    DELETE FROM public.tofu_state_locks WHERE state_key = p_state_key AND lock_id = p_lock_id;
    RETURN FOUND;
END;
$$;

DROP FUNCTION IF EXISTS public.validate_tofu_state_lock(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.validate_tofu_state_lock(p_state_key TEXT, p_lock_id TEXT)
RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.tofu_state_locks
        WHERE state_key = p_state_key AND lock_id = p_lock_id AND expires_at > now()
    );
$$;

-- Staff/system-only force-unlock for a stranded state lock (e.g. after a cancelled apply's
-- runner was SIGKILLed before it could UNLOCK). It must NEVER be a naive DELETE: a zombie
-- writer from the killed apply could still be mid-flight, and its state-write POST presents
-- the OLD lock_id as the fencing token. So we ROTATE lock_id (invalidating that fence — the
-- zombie's ?ID= now fails validate_tofu_state_lock) and BUMP the monotonic generation (the
-- same steal invariant acquire_tofu_state_lock uses), then expire the row so a fresh apply
-- can immediately steal it. Returns whether a lock existed for the key. Not a customer action
-- (no alethia_app GRANT) — invoked by the service role from a staff/system path.
DROP FUNCTION IF EXISTS public.force_release_tofu_state_lock(TEXT);
CREATE OR REPLACE FUNCTION public.force_release_tofu_state_lock(p_state_key TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    UPDATE public.tofu_state_locks
       SET generation = generation + 1,
           lock_id = 'force-released-' || gen_random_uuid()::text,
           info = COALESCE(info, '{}'::jsonb) || jsonb_build_object('force_released_at', now()),
           expires_at = now() - INTERVAL '1 second'
     WHERE state_key = p_state_key;
    RETURN FOUND;
END;
$$;

-- force_release is a break-glass / operator action, NOT part of the normal tofu-state lock
-- lifecycle (acquire/validate/release). Postgres grants EXECUTE to PUBLIC by default, so without
-- this REVOKE the least-privilege runtime role (alethia_app, used by the RLS + tofu-state-proxy
-- paths) could force-release a live lock and fence a running apply. The superuser service role
-- (getServiceDb → forceReleaseStateLock) owns the function and is unaffected by the revoke.
REVOKE EXECUTE ON FUNCTION public.force_release_tofu_state_lock(TEXT) FROM PUBLIC;

-- Releases any state lock still held by a job that has just gone TERMINAL. Called on the runner's
-- terminal status callback, at which point the tofu process in that runner has already exited — so
-- there is no live writer, only a lock nobody will ever unlock.
--
-- Why this must exist: the ONLY normal release is tofu's own UNLOCK call. A tofu that is killed (a
-- cancel, an OOM, a runner crash) never sends it, so the lock strands for the full 3h TTL and every
-- later job on that state — including the DESTROY sent to clean up the mess — fails with "state
-- already locked". Observed for real, and the manual fix (deleting the lock row) is far worse: it
-- fences a still-live writer mid-write and strands the resources it had already created.
--
-- So: rotate + bump the fencing generation exactly like force_release (NEVER a naive delete) — a
-- zombie writer's stale ?ID= then fails the fence instead of corrupting state — and scope strictly to
-- locks this job holds. A lock held by a DIFFERENT job is left alone.
DROP FUNCTION IF EXISTS public.release_tofu_state_locks_for_job(UUID);
CREATE OR REPLACE FUNCTION public.release_tofu_state_locks_for_job(p_job_id UUID)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE released INTEGER;
BEGIN
    UPDATE public.tofu_state_locks
       SET generation = generation + 1,
           lock_id = 'job-terminal-released-' || gen_random_uuid()::text,
           info = COALESCE(info, '{}'::jsonb)
                  || jsonb_build_object('released_at', now(), 'released_by', 'job-terminal'),
           expires_at = now() - INTERVAL '1 second'
     WHERE job_id = p_job_id;
    GET DIAGNOSTICS released = ROW_COUNT;
    RETURN released;
END;
$$;

-- Same reasoning as force_release: a lifecycle short-circuit the least-privilege runtime role must
-- not be able to invoke (it could otherwise fence a live apply). Service role only.
REVOKE EXECUTE ON FUNCTION public.release_tofu_state_locks_for_job(UUID) FROM PUBLIC;

-- Per-VM fleet bootstrap token redemption (E0 0b). Atomic + instance-bound + reusable-within-TTL:
-- the first redeem binds instance_id; the SAME instance may re-redeem (restart / lost-response
-- retry), a DIFFERENT instance or an expired token is rejected (ok=false). Returns the currently
-- linked runner_id (NULL on first use). SECURITY DEFINER: called from the runner-facing bootstrap
-- route; the token is a shared secret only for the one VM it was minted for.
DROP FUNCTION IF EXISTS public.redeem_bootstrap_token(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.redeem_bootstrap_token(p_token_hash TEXT, p_instance_id TEXT)
RETURNS TABLE(ok BOOLEAN, runner_id UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    UPDATE public.runner_bootstrap_tokens t
       SET instance_id = p_instance_id
     WHERE t.token_hash = p_token_hash
       AND t.expires_at > now()
       AND (t.instance_id IS NULL OR t.instance_id IS NOT DISTINCT FROM p_instance_id)
    RETURNING t.runner_id INTO runner_id;
    ok := FOUND;
    RETURN NEXT;
END;
$$;

-- ----------------------------------------------------------------------------
-- Guarded env-status transition (compare-and-swap). EVERY write to
-- project_environments.status routes through here (lib/db/env-status.ts) so a
-- late / racing runner callback can't clobber a newer terminal state
-- (last-writer-wins). A single PK-indexed UPDATE gated on the current status ∈
-- p_expected_from; returns whether a row moved. FALSE = the env wasn't in a legal
-- from-state → the transition was correctly rejected (the TS caller logs + alerts,
-- and for runner callbacks never throws: a lost race must not fail a status PUT).
-- It never raises on a no-op. NOT security-definer — it runs with the caller's RLS
-- (service role bypasses; an owner-scoped tx is policy-checked), matching how the
-- sibling env writes are scoped. p_job_id is carry-through context for the caller's
-- structured log / audit, deliberately not written here.
DROP FUNCTION IF EXISTS public.set_env_status(UUID, TEXT[], TEXT, UUID);
CREATE OR REPLACE FUNCTION public.set_env_status(
    p_env_id UUID, p_expected_from TEXT[], p_to TEXT, p_job_id UUID DEFAULT NULL
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
    UPDATE public.project_environments
       SET status = p_to::public.project_status, updated_at = now()
     WHERE id = p_env_id
       AND status = ANY (p_expected_from::public.project_status[]);
    RETURN FOUND;
END;
$$;
GRANT EXECUTE ON FUNCTION public.set_env_status(UUID, TEXT[], TEXT, UUID) TO alethia_app;

-- ── Retention GC (B2c reconcile loop) ───────────────────────────────────────────────
-- Bounded, best-effort garbage collection wired into the supervised reconcile loop
-- (lib/reconcile/gc.ts). Each call deletes at most p_limit rows so it can NEVER take a
-- table-wide lock or run long — the loop calls it every tick, so a backlog drains over
-- several passes and then no-ops. FOR UPDATE SKIP LOCKED makes concurrent app instances
-- safe: two loops racing the same window claim disjoint rows instead of blocking.

-- Delete job_logs older than the retention window (default 30d). Oldest first by
-- created_at; the created_at btree (idx_job_logs_created_at) serves the range filter +
-- ordered LIMIT as an index scan, so an empty steady-state window costs one index probe
-- instead of a full pkey/seq scan every 15m (mirrors gc_fleet_actions). Same physical set
-- as oldest-by-id — id-order == insert-order == created_at-order — so semantics are
-- unchanged. job_logs has a FK to jobs ON DELETE CASCADE, but we only delete the log rows
-- themselves here.
DROP FUNCTION IF EXISTS public.gc_job_logs(INTERVAL, INTEGER);
CREATE OR REPLACE FUNCTION public.gc_job_logs(
    p_age INTERVAL DEFAULT INTERVAL '30 days', p_limit INTEGER DEFAULT 5000
) RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INTEGER;
BEGIN
    WITH doomed AS (
        SELECT jl.id
        FROM public.job_logs jl
        WHERE jl.created_at < now() - p_age
        ORDER BY jl.created_at
        LIMIT p_limit
        FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.job_logs jl
    USING doomed d
    WHERE jl.id = d.id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;
GRANT EXECUTE ON FUNCTION public.gc_job_logs(INTERVAL, INTEGER) TO alethia_app;

-- Delete fleet_actions ledger rows older than the retention window (default 90d). The
-- #345 durable fleet-actions ledger has no GC of its own; unbounded it grows forever.
-- Oldest first by created_at; the created_at-leading index (idx_fleet_actions_created_at)
-- serves the range filter + ordered LIMIT as an index scan (the (provider, created_at)
-- index CANNOT — its leading provider column is unconstrained here), keeping the GC cheap.
DROP FUNCTION IF EXISTS public.gc_fleet_actions(INTERVAL, INTEGER);
CREATE OR REPLACE FUNCTION public.gc_fleet_actions(
    p_age INTERVAL DEFAULT INTERVAL '90 days', p_limit INTEGER DEFAULT 5000
) RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INTEGER;
BEGIN
    WITH doomed AS (
        SELECT fa.id
        FROM public.fleet_actions fa
        WHERE fa.created_at < now() - p_age
        ORDER BY fa.created_at
        LIMIT p_limit
        FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.fleet_actions fa
    USING doomed d
    WHERE fa.id = d.id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;
GRANT EXECUTE ON FUNCTION public.gc_fleet_actions(INTERVAL, INTEGER) TO alethia_app;

-- Delete authz_activity_log rows older than the retention window (default 365d). The PDP writes
-- this append-only governance/audit log on EVERY enforce(), so unbounded it grows forever; a
-- 365-day window keeps a full year of decisions/denials (SOC2-friendly audit retention) and
-- trims the rest. Oldest first by ts; the ts-leading index (idx_authz_activity_ts) serves the
-- range filter + ordered LIMIT as an index scan (the (org_id, id) read index CANNOT — its leading
-- org_id column is unconstrained here), so an empty steady-state window costs one index probe
-- instead of a seq scan every pass (mirrors gc_fleet_actions). FOR UPDATE SKIP LOCKED makes
-- concurrent app instances safe: two loops racing the same window claim disjoint rows.
DROP FUNCTION IF EXISTS public.gc_authz_activity_log(INTERVAL, INTEGER);
CREATE OR REPLACE FUNCTION public.gc_authz_activity_log(
    p_age INTERVAL DEFAULT INTERVAL '365 days', p_limit INTEGER DEFAULT 5000
) RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count INTEGER;
BEGIN
    -- Flag this transaction as the retention GC so the append-only WORM trigger
    -- (authz_activity_log_worm, below) permits the pruning DELETE. SET LOCAL is
    -- transaction-scoped, so it's automatically cleared when the GC txn ends and
    -- can't leak the exemption to any later statement. No other caller sets this.
    PERFORM set_config('app.authz_gc', 'on', true);
    WITH doomed AS (
        SELECT al.id
        FROM public.authz_activity_log al
        WHERE al.ts < now() - p_age
        ORDER BY al.ts
        LIMIT p_limit
        FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.authz_activity_log al
    USING doomed d
    WHERE al.id = d.id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;
GRANT EXECUTE ON FUNCTION public.gc_authz_activity_log(INTERVAL, INTEGER) TO alethia_app;

-- ── authz_activity_log: tenant-scoped RLS + GC-aware append-only WORM ─────────────────────────────
-- The PDP governance/audit log is written on every enforce() and read by the Activity viewer /
-- CLI. All three real paths — recordActivity (lib/authz/activity.ts), readActivityPage
-- (lib/rpc/procedures/activity.ts), and gc_authz_activity_log (via the reconcile loop) — run under
-- the BYPASSRLS service role (getServiceDb), so this table previously had NO tenant RLS and the app
-- role held the blanket GRANT (SELECT/INSERT/UPDATE/DELETE) at the top of this file. Two gaps closed:
--
-- 1. DEFENSE-IN-DEPTH TENANT RLS. Enable RLS with an org-scoped SELECT policy (mirroring audit_log's
--    key) and NO insert/update/delete policy. The service role bypasses RLS so the real read/write
--    paths are unaffected; but should the least-privilege alethia_app role ever touch this table, a
--    SELECT is org-filtered and every write/mutation is denied.
ALTER TABLE public.authz_activity_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS authz_activity_select ON public.authz_activity_log;
CREATE POLICY authz_activity_select ON public.authz_activity_log FOR SELECT
  USING (org_id = current_setting('app.current_org', true)::uuid);

-- 2. APPEND-ONLY WORM — but GC-aware. audit_log stays immutable via RLS alone (no UPDATE/DELETE
--    policy), which binds only the app role, NOT the BYPASSRLS service role that writes this log. So
--    (like breakglass_audit) a trigger makes the table immutable regardless of the caller's role. The
--    difference from breakglass: this log HAS a legitimate deleter — the retention GC. An absolute
--    WORM would block the GC's own prune. So the trigger is GC-aware: UPDATE and TRUNCATE are never
--    permitted; DELETE is permitted ONLY while app.authz_gc='on', which ONLY gc_authz_activity_log
--    sets (above), for its own transaction. This closes the casual/app/service tamper path while
--    keeping retention working. (A superuser could still DISABLE the trigger or set app.authz_gc by
--    hand — an out-of-band, itself-auditable act, not reachable from application code.) The INSERT
--    append path is untouched, so recordActivity keeps writing.
CREATE OR REPLACE FUNCTION public.authz_activity_log_worm()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Only the retention GC may prune, and only while it has flagged its own txn.
    IF current_setting('app.authz_gc', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION
        'authz_activity_log is append-only: DELETE is only permitted by the retention GC (gc_authz_activity_log)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD; -- permitted GC delete proceeds (BEFORE-row trigger: RETURN OLD = allow)
  END IF;
  -- UPDATE (row) and TRUNCATE (statement): no legitimate case exists — always reject.
  RAISE EXCEPTION 'authz_activity_log is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS authz_activity_log_no_mutate ON public.authz_activity_log;
CREATE TRIGGER authz_activity_log_no_mutate
  BEFORE UPDATE OR DELETE ON public.authz_activity_log
  FOR EACH ROW EXECUTE FUNCTION public.authz_activity_log_worm();

DROP TRIGGER IF EXISTS authz_activity_log_no_truncate ON public.authz_activity_log;
CREATE TRIGGER authz_activity_log_no_truncate
  BEFORE TRUNCATE ON public.authz_activity_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_activity_log_worm();

-- Belt-and-braces: revoke the mutation grants outright (the top-of-file blanket GRANT hands the app
-- role UPDATE/DELETE; strip them here) so the privilege isn't even present. The trigger is the hard
-- stop; this removes the grant too. INSERT/SELECT stay revoke-free (SELECT is RLS-scoped above; the
-- app role never inserts here — the service role does).
REVOKE UPDATE, DELETE, TRUNCATE ON public.authz_activity_log FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.authz_activity_log FROM alethia_app';
  END IF;
END $$;

-- authz_activity_log.xact_id (EDN-S3, spec editions-identity-schema.md §3.8): the writing
-- transaction's id, for the audit stream's commit-safe cursor `(xact_id, id)` (§7.2). This is the
-- column's SECOND step. The migration added it nullable with no default, which is a catalog-only
-- change: the WORM table is not rewritten and every existing row stays NULL. Only now does it get
-- its default, which stamps new rows. Declaring the default in the drizzle schema instead would put
-- it on the ADD COLUMN, where a volatile default rewrites the table and stamps every old row with
-- the migration's own transaction id. Setting a default is idempotent, so re-running this file is
-- harmless.
ALTER TABLE public.authz_activity_log
  ALTER COLUMN xact_id SET DEFAULT (pg_current_xact_id()::text)::bigint;

-- ── The deployment tables (DD-D4, #10690; lib/db/schema/deployments.ts) ──────────────────────────────
--
-- THE ORG IS THE DATABASE'S COPY. deployments take org_id from their project (derive_component_org_id,
-- the component family's trigger, which reads NEW.project_id); deployment_revisions and
-- deployment_events take it from their deployment (derive_org_id_from_parent). Both OVERWRITE whatever
-- the writer supplied and raise when the parent yields none; the `<table>_org_id_present` CHECKs make
-- NULL unstorable on a path that skips them. The trigger and CHECK are NOT named `<table>_set_org_id` /
-- `<table>_org_id_nn`: tests/integration/component-org-id.test.ts holds those names to the component
-- family exactly. deployments are not in project_component_tables() (that list
-- is compared against project-components.ts), so the propagation below is their own: a project that
-- changes org takes its deployments along, and a deployment that changes org takes its revisions and
-- events. Each child UPDATE re-fires the child's derive trigger, which reads the row just updated and
-- so agrees. Definer rights for the reason derive_component_org_id states.
DROP TRIGGER IF EXISTS deployments_derive_org_id ON public.deployments;
CREATE TRIGGER deployments_derive_org_id
  BEFORE INSERT OR UPDATE OF project_id, org_id ON public.deployments
  FOR EACH ROW EXECUTE FUNCTION public.derive_component_org_id();

DROP TRIGGER IF EXISTS deployment_revisions_derive_org_id ON public.deployment_revisions;
CREATE TRIGGER deployment_revisions_derive_org_id
  BEFORE INSERT OR UPDATE OF deployment_id, org_id ON public.deployment_revisions
  FOR EACH ROW EXECUTE FUNCTION public.derive_org_id_from_parent('deployments', 'deployment_id');

DROP TRIGGER IF EXISTS deployment_events_derive_org_id ON public.deployment_events;
CREATE TRIGGER deployment_events_derive_org_id
  BEFORE INSERT OR UPDATE OF deployment_id, org_id ON public.deployment_events
  FOR EACH ROW EXECUTE FUNCTION public.derive_org_id_from_parent('deployments', 'deployment_id');

CREATE OR REPLACE FUNCTION public.propagate_project_org_id_to_deployments()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.deployments SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_propagate_org_id_to_deployments ON public.projects;
CREATE TRIGGER projects_propagate_org_id_to_deployments
  AFTER UPDATE OF org_id ON public.projects
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_project_org_id_to_deployments();

CREATE OR REPLACE FUNCTION public.propagate_deployment_org_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.deployment_revisions SET org_id = NEW.org_id
   WHERE deployment_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  UPDATE public.deployment_events SET org_id = NEW.org_id
   WHERE deployment_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS deployments_propagate_org_id ON public.deployments;
CREATE TRIGGER deployments_propagate_org_id
  AFTER UPDATE OF org_id ON public.deployments
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_deployment_org_id();

-- A deployment's environment must be one of its project's, and its service (when set) one of that
-- environment's. RLS checks org_id only; nothing there ties environment_id or service_id to the
-- project, so an ingest that resolved a unit wrongly could file it under another project's
-- environment, and that environment's list would show it. Invoker rights, as git_pr_plans_bind_target.
-- An update that only clears service_id (the ON DELETE SET NULL of a deleted service) is let through
-- unchecked: during a project's cascade delete it can run after the environment row is already gone,
-- and checking it then would refuse the project's deletion.
CREATE OR REPLACE FUNCTION public.deployments_bind_target()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.service_id IS NULL
     AND NEW.project_id = OLD.project_id AND NEW.environment_id = OLD.environment_id THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                  WHERE e.id = NEW.environment_id AND e.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'deployments: environment % is not an environment of project %', NEW.environment_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.service_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.project_services s
                  WHERE s.id = NEW.service_id AND s.project_id = NEW.project_id
                    AND s.environment_id = NEW.environment_id) THEN
    RAISE EXCEPTION 'deployments: service % is not a service of environment %', NEW.service_id, NEW.environment_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployments_bind_target ON public.deployments;
CREATE TRIGGER deployments_bind_target
  BEFORE INSERT OR UPDATE OF project_id, environment_id, service_id ON public.deployments
  FOR EACH ROW EXECUTE FUNCTION public.deployments_bind_target();

-- A revision a deployment runs, or an event is about, must be one of THAT deployment's revisions. The
-- foreign keys only say the revision exists; without this a unit could show another unit's commit as
-- what it runs, or an event could name another org's revision id. Invoker rights: under the app role
-- (which may INSERT events) a revision the caller cannot see is refused like a missing one.
CREATE OR REPLACE FUNCTION public.deployments_bind_revision()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.running_revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.deployment_revisions r
                  WHERE r.id = NEW.running_revision_id AND r.deployment_id = NEW.id) THEN
    RAISE EXCEPTION 'deployments: revision % is not a revision of deployment %', NEW.running_revision_id, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployments_bind_revision ON public.deployments;
CREATE TRIGGER deployments_bind_revision
  BEFORE INSERT OR UPDATE OF running_revision_id ON public.deployments
  FOR EACH ROW EXECUTE FUNCTION public.deployments_bind_revision();

CREATE OR REPLACE FUNCTION public.deployment_events_bind_revision()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.deployment_revisions r
                  WHERE r.id = NEW.revision_id AND r.deployment_id = NEW.deployment_id) THEN
    RAISE EXCEPTION 'deployment_events: revision % is not a revision of deployment %', NEW.revision_id, NEW.deployment_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.previous_revision_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.deployment_revisions r
                  WHERE r.id = NEW.previous_revision_id AND r.deployment_id = NEW.deployment_id) THEN
    RAISE EXCEPTION 'deployment_events: revision % is not a revision of deployment %', NEW.previous_revision_id, NEW.deployment_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS deployment_events_bind_revision ON public.deployment_events;
CREATE TRIGGER deployment_events_bind_revision
  BEFORE INSERT OR UPDATE OF deployment_id, revision_id, previous_revision_id ON public.deployment_events
  FOR EACH ROW EXECUTE FUNCTION public.deployment_events_bind_revision();

-- ROW SECURITY. ORG-BOUNDED READS, the projects/jobs arm: visible in the org they belong to and in the
-- caller's personal org; NULL GUCs deny. WRITES:
--   * deployments and deployment_revisions are written by the delivery ingest on the service role
--     (the cluster agent's deltas arrive with no user scope). The app role gets SELECT only: no write
--     policy, and the write grants revoked so an attempt fails loudly instead of touching no row.
--   * deployment_events also take the receipts of actions a person or agent asks for, written in the
--     caller's scope: SELECT and INSERT, never UPDATE or DELETE (append-only for the app; the
--     retention pass runs on the service role). The derive trigger runs BEFORE the INSERT policy's
--     WITH CHECK, so an event naming another org's deployment arrives carrying that org and is refused.
-- ENABLE first — without it the policies are inert. Not FORCEd, as no table here is.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['deployments', 'deployment_revisions', 'deployment_events']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS org_read ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY org_read ON public.%I FOR SELECT
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

DROP POLICY IF EXISTS org_insert ON public.deployment_events;
CREATE POLICY org_insert ON public.deployment_events FOR INSERT
  WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
              OR org_id = current_setting('app.current_owner', true)::uuid);

-- The top-of-file GRANT re-runs on every migrate, so these REVOKEs must stay below it.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.deployments FROM alethia_app';
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.deployment_revisions FROM alethia_app';
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.deployment_events FROM alethia_app';
  END IF;
END $$;

-- ── The cluster upgrade tables (GP-D7-06, #10691; lib/db/schema/upgrades.ts) ─────────────────────────
--
-- THE ORG IS THE DATABASE'S COPY, as for deployments: runs take org_id from their project
-- (derive_component_org_id), stages from their run (derive_org_id_from_parent). A project that changes
-- org takes its runs along, and a run that changes org takes its stages. Not named `_set_org_id`: see
-- the deployments block above.
DROP TRIGGER IF EXISTS cluster_upgrade_runs_derive_org_id ON public.cluster_upgrade_runs;
CREATE TRIGGER cluster_upgrade_runs_derive_org_id
  BEFORE INSERT OR UPDATE OF project_id, org_id ON public.cluster_upgrade_runs
  FOR EACH ROW EXECUTE FUNCTION public.derive_component_org_id();

DROP TRIGGER IF EXISTS cluster_upgrade_stages_derive_org_id ON public.cluster_upgrade_stages;
CREATE TRIGGER cluster_upgrade_stages_derive_org_id
  BEFORE INSERT OR UPDATE OF run_id, org_id ON public.cluster_upgrade_stages
  FOR EACH ROW EXECUTE FUNCTION public.derive_org_id_from_parent('cluster_upgrade_runs', 'run_id');

CREATE OR REPLACE FUNCTION public.propagate_project_org_id_to_cluster_upgrade_runs()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.cluster_upgrade_runs SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_propagate_org_id_to_cluster_upgrade_runs ON public.projects;
CREATE TRIGGER projects_propagate_org_id_to_cluster_upgrade_runs
  AFTER UPDATE OF org_id ON public.projects
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_project_org_id_to_cluster_upgrade_runs();

CREATE OR REPLACE FUNCTION public.propagate_cluster_upgrade_run_org_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.cluster_upgrade_stages SET org_id = NEW.org_id
   WHERE run_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS cluster_upgrade_runs_propagate_org_id ON public.cluster_upgrade_runs;
CREATE TRIGGER cluster_upgrade_runs_propagate_org_id
  AFTER UPDATE OF org_id ON public.cluster_upgrade_runs
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_cluster_upgrade_run_org_id();

-- A run's environment must be one of its project's, and its cluster that environment's cluster. RLS
-- checks org_id only; nothing there ties the ids to each other. A run is created against a cluster
-- that exists (cluster_id NULL only ever arrives later, by the cluster's deletion), and a rollback
-- must undo a SUCCEEDED run of the same cluster. INSERT only: cluster_upgrade_runs_keep_history
-- refuses any later change of these columns. Invoker rights, as deployments_bind_target.
CREATE OR REPLACE FUNCTION public.cluster_upgrade_runs_bind()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.cluster_id IS NULL THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: a run must name the cluster it upgrades'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                  WHERE e.id = NEW.environment_id AND e.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: environment % is not an environment of project %', NEW.environment_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_cluster c
                  WHERE c.id = NEW.cluster_id AND c.project_id = NEW.project_id
                    AND c.environment_id = NEW.environment_id) THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: cluster % is not the cluster of environment %', NEW.cluster_id, NEW.environment_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.rollback_of_run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.cluster_upgrade_runs r
                  WHERE r.id = NEW.rollback_of_run_id AND r.cluster_id = NEW.cluster_id
                    AND r.state = 'succeeded') THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: run % is not a succeeded run of cluster %', NEW.rollback_of_run_id, NEW.cluster_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cluster_upgrade_runs_bind ON public.cluster_upgrade_runs;
CREATE TRIGGER cluster_upgrade_runs_bind
  BEFORE INSERT ON public.cluster_upgrade_runs
  FOR EACH ROW EXECUTE FUNCTION public.cluster_upgrade_runs_bind();

-- HISTORY IS KEPT (the schema file's header). On every UPDATE of a run:
--   * The columns that say WHAT was asked, by whom, are immutable: everything except the mutable list
--     below. A column added later is immutable until it is added to that list on purpose.
--   * cluster_id may only become NULL, which is the cluster's deletion (ON DELETE SET NULL). A live run
--     whose cluster is deleted is ended here as `abandoned`, with the reason, so it never stays live
--     against nothing.
--   * Once approved, the approval and everything it binds (plan digest, pre-flight receipt, digest and
--     findings) are immutable; the plan job may only be pruned (NULL).
--   * A final run is frozen: only org_id (propagation), the plan job's pruning and the one transition
--     succeeded → rolled_back may touch it.
CREATE OR REPLACE FUNCTION public.cluster_upgrade_runs_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['org_id', 'cluster_id', 'state', 'preflight_receipt_ref', 'preflight_digest',
    'preflight_findings', 'preflight_finished_at', 'plan_job_id', 'plan_digest', 'approval_id', 'approved_at',
    'started_at', 'finished_at', 'rollback_until', 'receipt_ref', 'receipt_digest', 'outcome_reason', 'updated_at'];
  live CONSTANT text[] := ARRAY['preflight', 'awaiting_approval', 'approved', 'running', 'paused', 'stopped'];
BEGIN
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: run % keeps what was asked; start a new run instead', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cluster_id IS DISTINCT FROM OLD.cluster_id THEN
    IF NEW.cluster_id IS NOT NULL
       OR (to_jsonb(NEW) - ARRAY['cluster_id', 'org_id', 'updated_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['cluster_id', 'org_id', 'updated_at']) THEN
      RAISE EXCEPTION 'cluster_upgrade_runs: run % cannot move to another cluster', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.state = ANY (live) THEN
      NEW.state := 'abandoned';
      NEW.finished_at := greatest(now(), OLD.started_at);
      NEW.outcome_reason := 'The cluster was deleted before the upgrade finished.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.plan_job_id IS DISTINCT FROM OLD.plan_job_id AND NEW.plan_job_id IS NOT NULL AND OLD.approved_at IS NOT NULL THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: run % was approved for its plan; start a new run for another', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.approved_at IS NOT NULL AND (
       NEW.approval_id IS DISTINCT FROM OLD.approval_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.plan_digest IS DISTINCT FROM OLD.plan_digest OR NEW.preflight_digest IS DISTINCT FROM OLD.preflight_digest
       OR NEW.preflight_receipt_ref IS DISTINCT FROM OLD.preflight_receipt_ref
       OR NEW.preflight_findings IS DISTINCT FROM OLD.preflight_findings) THEN
    RAISE EXCEPTION 'cluster_upgrade_runs: run % keeps the approval and what it binds; start a new run instead', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.state = ANY (live)) THEN
    IF (to_jsonb(NEW) - ARRAY['org_id', 'plan_job_id', 'state', 'updated_at'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['org_id', 'plan_job_id', 'state', 'updated_at'])
       OR (NEW.state IS DISTINCT FROM OLD.state AND NOT (OLD.state = 'succeeded' AND NEW.state = 'rolled_back')) THEN
      RAISE EXCEPTION 'cluster_upgrade_runs: run % is finished (%) and is kept as it ended', OLD.id, OLD.state
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cluster_upgrade_runs_keep_history ON public.cluster_upgrade_runs;
CREATE TRIGGER cluster_upgrade_runs_keep_history
  BEFORE UPDATE ON public.cluster_upgrade_runs
  FOR EACH ROW EXECUTE FUNCTION public.cluster_upgrade_runs_keep_history();

-- A stage is added only to a LIVE run, and a retry (attempt n > 1) only after attempt n-1 of the same
-- stage (same kind and name) failed or was refused. A stage's identity and requester are immutable, and a final
-- stage is frozen except for org_id (propagation) and its job's pruning (job_id → NULL).
CREATE OR REPLACE FUNCTION public.cluster_upgrade_stages_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  final CONSTANT text[] := ARRAY['succeeded', 'failed', 'skipped', 'refused', 'cancelled'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM public.cluster_upgrade_runs r
                    WHERE r.id = NEW.run_id
                      AND r.state IN ('preflight', 'awaiting_approval', 'approved', 'running', 'paused', 'stopped')) THEN
      RAISE EXCEPTION 'cluster_upgrade_stages: run % is not live; a finished run gets no new stage', NEW.run_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.attempt > 1 AND NOT EXISTS (SELECT 1 FROM public.cluster_upgrade_stages s
                    WHERE s.run_id = NEW.run_id AND s.ordinal = NEW.ordinal AND s.attempt = NEW.attempt - 1
                      AND s.kind = NEW.kind AND s.name = NEW.name AND s.state IN ('failed', 'refused')) THEN
      RAISE EXCEPTION 'cluster_upgrade_stages: attempt % of stage % follows no failed attempt', NEW.attempt, NEW.ordinal
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.ordinal IS DISTINCT FROM OLD.ordinal OR NEW.attempt IS DISTINCT FROM OLD.attempt
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.name IS DISTINCT FROM OLD.name
     OR NEW.target_version IS DISTINCT FROM OLD.target_version OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.actor_kind IS DISTINCT FROM OLD.actor_kind OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
     OR NEW.via IS DISTINCT FROM OLD.via OR NEW.client IS DISTINCT FROM OLD.client
     OR NEW.credential_ref IS DISTINCT FROM OLD.credential_ref OR NEW.command_id IS DISTINCT FROM OLD.command_id THEN
    RAISE EXCEPTION 'cluster_upgrade_stages: stage % keeps its place and target; a retry is a new attempt', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = ANY (final) AND (
       (to_jsonb(NEW) - ARRAY['org_id', 'job_id']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['org_id', 'job_id'])
       OR (NEW.job_id IS DISTINCT FROM OLD.job_id AND NEW.job_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'cluster_upgrade_stages: stage % is finished (%) and is kept as it ended', OLD.id, OLD.state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cluster_upgrade_stages_keep_history ON public.cluster_upgrade_stages;
CREATE TRIGGER cluster_upgrade_stages_keep_history
  BEFORE INSERT OR UPDATE ON public.cluster_upgrade_stages
  FOR EACH ROW EXECUTE FUNCTION public.cluster_upgrade_stages_keep_history();

-- NOT DELETED DIRECTLY. A run or stage goes only with its environment or project (a cascade, which
-- fires this at trigger depth 2 or more, from the foreign key's own trigger). A DELETE statement
-- naming these tables fires it at depth 1 and is refused, on every role: there is no retention pass
-- to make room for (the schema file's RETENTION).
CREATE OR REPLACE FUNCTION public.cluster_upgrade_keep_history_on_delete()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION '%: upgrade history is kept; it goes only with its environment', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;

DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['cluster_upgrade_runs', 'cluster_upgrade_stages']) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_keep_history_on_delete ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_keep_history_on_delete BEFORE DELETE ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.cluster_upgrade_keep_history_on_delete()', tbl);
  END LOOP;
END $$;

-- ROW SECURITY. Org-bounded reads, the projects/jobs arm (NULL GUCs deny). The app role writes
-- nothing: runs and stages are written by the upgrade executor on the service role, and a request
-- reaches it through the approval path, never as a row the caller inserts. The write grants are
-- revoked so an attempt fails loudly. ENABLE first; not FORCEd, as no table here is.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['cluster_upgrade_runs', 'cluster_upgrade_stages']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS org_read ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY org_read ON public.%I FOR SELECT
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- The top-of-file GRANT re-runs on every migrate, so these REVOKEs must stay below it.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.cluster_upgrade_runs FROM alethia_app';
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.cluster_upgrade_stages FROM alethia_app';
  END IF;
END $$;

-- ── The backup and restore tables (GP-D7-07, GP-D7-08, #10692; lib/db/schema/backups.ts) ─────────────
--
-- THE ORG IS THE DATABASE'S COPY, as for deployments and upgrades: all three tables take org_id from
-- their project (derive_component_org_id), and a project that changes org takes its rows along. Not
-- named `_set_org_id`: see the deployments block above.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['backup_policies', 'restore_runs', 'restore_drills']) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_derive_org_id ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_derive_org_id BEFORE INSERT OR UPDATE OF project_id, org_id ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.derive_component_org_id()', tbl);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.propagate_project_org_id_to_backups()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.backup_policies SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  UPDATE public.restore_runs SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  UPDATE public.restore_drills SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_propagate_org_id_to_backups ON public.projects;
CREATE TRIGGER projects_propagate_org_id_to_backups
  AFTER UPDATE OF org_id ON public.projects
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_project_org_id_to_backups();

-- THE RESOURCE IS BOUND ON INSERT. RLS checks org_id only; nothing there ties the ids to each other.
-- The environment must be one of the project's. A database must be a database of that environment. A
-- cluster must be the project's, and for cluster state that environment's own (a namespace environment
-- on a shared fabric backs up its volumes on the fabric's cluster, whose row another environment owns).
-- The resource must exist when the row is written: NULL only ever arrives later, by its deletion (ON
-- DELETE SET NULL). A run or drill naming a policy must name one on the same resource. A run's
-- restored database (written when the restore created one) must be in the same environment. The
-- keep_history triggers below refuse any later change of these columns. Invoker rights, as
-- deployments_bind_target.
CREATE OR REPLACE FUNCTION public.backup_resource_bind()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                    WHERE e.id = NEW.environment_id AND e.project_id = NEW.project_id) THEN
      RAISE EXCEPTION '%: environment % is not an environment of project %', TG_TABLE_NAME, NEW.environment_id, NEW.project_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.resource_kind = 'database' THEN
      IF NEW.database_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.project_databases d
                      WHERE d.id = NEW.database_id AND d.project_id = NEW.project_id
                        AND d.environment_id = NEW.environment_id) THEN
        RAISE EXCEPTION '%: database % is not a database of environment %', TG_TABLE_NAME, NEW.database_id, NEW.environment_id
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.cluster_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.project_cluster c
                      WHERE c.id = NEW.cluster_id AND c.project_id = NEW.project_id
                        AND (NEW.resource_kind <> 'cluster_state' OR c.environment_id = NEW.environment_id)) THEN
      RAISE EXCEPTION '%: cluster % is not a cluster this environment can back up', TG_TABLE_NAME, NEW.cluster_id
        USING ERRCODE = 'check_violation';
    END IF;
    -- Nested, not ANDed: PL/pgSQL resolves every NEW field an expression names before it evaluates
    -- any of it, and backup_policies has no policy_id.
    IF TG_TABLE_NAME <> 'backup_policies' THEN
      IF NEW.policy_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM public.backup_policies p
            WHERE p.id = NEW.policy_id AND p.environment_id = NEW.environment_id
              AND p.resource_kind = NEW.resource_kind
              AND p.database_id IS NOT DISTINCT FROM NEW.database_id
              AND p.cluster_id IS NOT DISTINCT FROM NEW.cluster_id
              AND p.volume_namespace IS NOT DISTINCT FROM NEW.volume_namespace
              AND p.volume_claim IS NOT DISTINCT FROM NEW.volume_claim) THEN
        RAISE EXCEPTION '%: policy % does not protect this resource', TG_TABLE_NAME, NEW.policy_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'restore_runs' THEN
    IF NEW.restored_database_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.restored_database_id IS DISTINCT FROM OLD.restored_database_id)
       AND NOT EXISTS (SELECT 1 FROM public.project_databases d
                        WHERE d.id = NEW.restored_database_id AND d.project_id = NEW.project_id
                          AND d.environment_id = NEW.environment_id
                          AND d.id IS DISTINCT FROM NEW.database_id) THEN
      RAISE EXCEPTION 'restore_runs: database % is not a new database of environment %', NEW.restored_database_id, NEW.environment_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS backup_policies_bind ON public.backup_policies;
CREATE TRIGGER backup_policies_bind
  BEFORE INSERT ON public.backup_policies
  FOR EACH ROW EXECUTE FUNCTION public.backup_resource_bind();

DROP TRIGGER IF EXISTS restore_runs_bind ON public.restore_runs;
CREATE TRIGGER restore_runs_bind
  BEFORE INSERT OR UPDATE OF restored_database_id ON public.restore_runs
  FOR EACH ROW EXECUTE FUNCTION public.backup_resource_bind();

DROP TRIGGER IF EXISTS restore_drills_bind ON public.restore_drills;
CREATE TRIGGER restore_drills_bind
  BEFORE INSERT ON public.restore_drills
  FOR EACH ROW EXECUTE FUNCTION public.backup_resource_bind();

-- A reference column that may only be CLEARED after insert (its target's ON DELETE SET NULL) or, when
-- it starts NULL and `fill_once` is true, set once. True when NEW changes `col` in any other way.
CREATE OR REPLACE FUNCTION public.backup_ref_moved(old_row jsonb, new_row jsonb, col text, fill_once boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT (new_row -> col) IS DISTINCT FROM (old_row -> col)
     AND jsonb_typeof(new_row -> col) <> 'null'
     AND NOT (fill_once AND jsonb_typeof(old_row -> col) = 'null');
$$;

-- HISTORY IS KEPT: a POLICY. It is a setting, so its configuration changes (and the writer records who
-- changed it, in the actor columns and the activity log). What it protects never changes: the
-- resource, its kind and method, and the copied provider and name. A resource may only be cleared, by
-- its deletion, and that removes the policy. A removed policy is frozen.
CREATE OR REPLACE FUNCTION public.backup_policies_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['org_id', 'database_id', 'cluster_id', 'schedule', 'retention_days',
    'pitr_window_days', 'storage_ref', 'storage_immutable', 'deletion_protection', 'final_snapshot_on_delete',
    'drill_interval_days', 'next_drill_due_at', 'state', 'removed_at', 'actor_kind', 'actor_id', 'via',
    'client', 'credential_ref', 'updated_at'];
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF (n - mutable) IS DISTINCT FROM (o - mutable)
     OR public.backup_ref_moved(o, n, 'database_id', false) OR public.backup_ref_moved(o, n, 'cluster_id', false) THEN
    RAISE EXCEPTION 'backup_policies: policy % keeps what it protects; set a new policy instead', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'removed' THEN
    IF (n - ARRAY['org_id', 'database_id', 'cluster_id', 'updated_at']) IS DISTINCT FROM (o - ARRAY['org_id', 'database_id', 'cluster_id', 'updated_at']) THEN
      RAISE EXCEPTION 'backup_policies: policy % is removed and is kept as it ended', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.database_id IS NOT NULL AND NEW.database_id IS NULL) OR (OLD.cluster_id IS NOT NULL AND NEW.cluster_id IS NULL) THEN
    NEW.state := 'removed';
    NEW.removed_at := now();
    NEW.next_drill_due_at := NULL;
    NEW.drill_interval_days := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS backup_policies_keep_history ON public.backup_policies;
CREATE TRIGGER backup_policies_keep_history
  BEFORE UPDATE ON public.backup_policies
  FOR EACH ROW EXECUTE FUNCTION public.backup_policies_keep_history();

-- HISTORY IS KEPT: a RESTORE. On every UPDATE:
--   * What was asked (source, point and window, restored name, method, requester) is immutable:
--     everything except the mutable list. A column added later is immutable until put on it on purpose.
--   * The source (database_id, cluster_id) and the policy may only be cleared, by their deletion. A run
--     that loses its source before it switched is ended here as `abandoned`, so it never stays live
--     against nothing. A run that switched keeps its state: the retire step deletes the old copy.
--   * Each approval and what it binds (the plan digest) is immutable once given; the plan job may
--     only be pruned.
--   * The restored copy's read-back is immutable once recorded; its database row is set once.
--   * The switch (when, by whom, what it replaced) is immutable once recorded; retire_after may only
--     move later.
--   * A final run is frozen: only org_id and the pruning of its references may touch it.
CREATE OR REPLACE FUNCTION public.restore_runs_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['org_id', 'policy_id', 'database_id', 'cluster_id', 'restored_ref',
    'restored_point_at', 'restored_read_at', 'restored_database_id', 'plan_job_id', 'plan_digest',
    'approval_id', 'approved_at', 'restore_job_id', 'started_at', 'restored_at', 'switch_plan_digest',
    'switch_approval_id', 'switch_approved_at', 'switch_job_id', 'switched_at', 'replaced_ref',
    'switch_actor_kind', 'switch_actor_id', 'switch_via', 'switch_client', 'switch_credential_ref',
    'retire_after', 'retire_approval_id', 'retire_approved_at', 'retire_job_id', 'retired_at',
    'retire_actor_kind', 'retire_actor_id', 'retire_via', 'retire_client', 'retire_credential_ref',
    'state', 'finished_at', 'outcome_reason', 'updated_at'];
  refs CONSTANT text[] := ARRAY['org_id', 'policy_id', 'database_id', 'cluster_id', 'restored_database_id',
    'plan_job_id', 'restore_job_id', 'switch_job_id', 'retire_job_id', 'updated_at'];
  live CONSTANT text[] := ARRAY['planning', 'awaiting_approval', 'approved', 'restoring', 'restored',
    'awaiting_switch_approval', 'switching', 'switched', 'awaiting_retire_approval', 'retiring'];
  pre_switch CONSTANT text[] := ARRAY['planning', 'awaiting_approval', 'approved', 'restoring', 'restored',
    'awaiting_switch_approval', 'switching'];
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF (n - mutable) IS DISTINCT FROM (o - mutable) THEN
    RAISE EXCEPTION 'restore_runs: run % keeps what was asked; start a new run instead', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.backup_ref_moved(o, n, 'database_id', false) OR public.backup_ref_moved(o, n, 'cluster_id', false)
     OR public.backup_ref_moved(o, n, 'policy_id', false) OR public.backup_ref_moved(o, n, 'restored_database_id', true) THEN
    RAISE EXCEPTION 'restore_runs: run % cannot move to another resource', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF ((OLD.database_id IS NOT NULL AND NEW.database_id IS NULL) OR (OLD.cluster_id IS NOT NULL AND NEW.cluster_id IS NULL))
     AND OLD.state = ANY (pre_switch) THEN
    NEW.state := 'abandoned';
    NEW.finished_at := greatest(now(), OLD.started_at);
    NEW.outcome_reason := 'The source was deleted before the restore switched to its copy.';
    RETURN NEW;
  END IF;
  IF OLD.approved_at IS NOT NULL AND (NEW.approval_id IS DISTINCT FROM OLD.approval_id
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.plan_digest IS DISTINCT FROM OLD.plan_digest
       OR public.backup_ref_moved(o, n, 'plan_job_id', false)) THEN
    RAISE EXCEPTION 'restore_runs: run % keeps the restore approval and what it binds', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.switch_approved_at IS NOT NULL AND (NEW.switch_approval_id IS DISTINCT FROM OLD.switch_approval_id
       OR NEW.switch_approved_at IS DISTINCT FROM OLD.switch_approved_at
       OR NEW.switch_plan_digest IS DISTINCT FROM OLD.switch_plan_digest) THEN
    RAISE EXCEPTION 'restore_runs: run % keeps the switch approval and what it binds', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.retire_approved_at IS NOT NULL AND (NEW.retire_approval_id IS DISTINCT FROM OLD.retire_approval_id
       OR NEW.retire_approved_at IS DISTINCT FROM OLD.retire_approved_at) THEN
    RAISE EXCEPTION 'restore_runs: run % keeps the retire approval', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.restored_at IS NOT NULL AND (NEW.restored_at IS DISTINCT FROM OLD.restored_at
       OR NEW.restored_ref IS DISTINCT FROM OLD.restored_ref OR NEW.restored_read_at IS DISTINCT FROM OLD.restored_read_at
       OR NEW.restored_point_at IS DISTINCT FROM OLD.restored_point_at) THEN
    RAISE EXCEPTION 'restore_runs: run % keeps the restored copy as it was read back', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.switched_at IS NOT NULL AND (NEW.switched_at IS DISTINCT FROM OLD.switched_at
       OR NEW.replaced_ref IS DISTINCT FROM OLD.replaced_ref
       OR NEW.switch_actor_kind IS DISTINCT FROM OLD.switch_actor_kind OR NEW.switch_actor_id IS DISTINCT FROM OLD.switch_actor_id
       OR NEW.switch_via IS DISTINCT FROM OLD.switch_via OR NEW.switch_client IS DISTINCT FROM OLD.switch_client
       OR NEW.switch_credential_ref IS DISTINCT FROM OLD.switch_credential_ref
       OR NEW.retire_after IS NULL OR NEW.retire_after < OLD.retire_after) THEN
    RAISE EXCEPTION 'restore_runs: run % keeps the switch as it happened', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.state = ANY (live)) AND (
       (n - refs) IS DISTINCT FROM (o - refs)
       OR public.backup_ref_moved(o, n, 'restore_job_id', false) OR public.backup_ref_moved(o, n, 'switch_job_id', false)
       OR public.backup_ref_moved(o, n, 'retire_job_id', false) OR public.backup_ref_moved(o, n, 'restored_database_id', false)) THEN
    RAISE EXCEPTION 'restore_runs: run % is finished (%) and is kept as it ended', OLD.id, OLD.state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS restore_runs_keep_history ON public.restore_runs;
CREATE TRIGGER restore_runs_keep_history
  BEFORE UPDATE ON public.restore_runs
  FOR EACH ROW EXECUTE FUNCTION public.restore_runs_keep_history();

-- HISTORY IS KEPT: a DRILL. What was drilled and who asked is immutable. The resource and the policy
-- may only be cleared; a live drill that loses its resource is ended here as `cancelled`. The approval
-- and the signed receipt are immutable once recorded. A final drill is frozen, except for org_id, the
-- pruning of its references, and the one late fact a reaper may add: when the throwaway copy was
-- finally deleted.
CREATE OR REPLACE FUNCTION public.restore_drills_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['org_id', 'policy_id', 'database_id', 'cluster_id', 'state', 'approval_id',
    'approved_at', 'job_id', 'restored_point_at', 'backup_ref', 'drill_instance_name', 'drill_instance_ref',
    'drill_instance_deleted_at', 'checks', 'restore_seconds', 'started_at', 'finished_at', 'receipt_ref',
    'receipt_digest', 'signature_key_id', 'signature_algorithm', 'outcome_reason', 'updated_at'];
  late CONSTANT text[] := ARRAY['org_id', 'policy_id', 'database_id', 'cluster_id', 'job_id',
    'drill_instance_deleted_at', 'updated_at'];
  live CONSTANT text[] := ARRAY['scheduled', 'awaiting_approval', 'running'];
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF (n - mutable) IS DISTINCT FROM (o - mutable) THEN
    RAISE EXCEPTION 'restore_drills: drill % keeps what was drilled and who asked', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.backup_ref_moved(o, n, 'database_id', false) OR public.backup_ref_moved(o, n, 'cluster_id', false)
     OR public.backup_ref_moved(o, n, 'policy_id', false) THEN
    RAISE EXCEPTION 'restore_drills: drill % cannot move to another resource', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF ((OLD.database_id IS NOT NULL AND NEW.database_id IS NULL) OR (OLD.cluster_id IS NOT NULL AND NEW.cluster_id IS NULL))
     AND OLD.state = ANY (live) THEN
    NEW.state := 'cancelled';
    NEW.finished_at := greatest(now(), OLD.started_at);
    NEW.outcome_reason := 'The resource was deleted before the drill finished.';
    RETURN NEW;
  END IF;
  IF OLD.approved_at IS NOT NULL AND (NEW.approval_id IS DISTINCT FROM OLD.approval_id
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'restore_drills: drill % keeps its approval', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.receipt_ref IS NOT NULL AND (NEW.receipt_ref IS DISTINCT FROM OLD.receipt_ref
       OR NEW.receipt_digest IS DISTINCT FROM OLD.receipt_digest OR NEW.signature_key_id IS DISTINCT FROM OLD.signature_key_id
       OR NEW.signature_algorithm IS DISTINCT FROM OLD.signature_algorithm) THEN
    RAISE EXCEPTION 'restore_drills: drill % keeps its signed receipt', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.state = ANY (live)) AND (
       (n - late) IS DISTINCT FROM (o - late)
       OR public.backup_ref_moved(o, n, 'job_id', false)
       OR public.backup_ref_moved(o, n, 'drill_instance_deleted_at', true)) THEN
    RAISE EXCEPTION 'restore_drills: drill % is finished (%) and is kept as it ended', OLD.id, OLD.state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS restore_drills_keep_history ON public.restore_drills;
CREATE TRIGGER restore_drills_keep_history
  BEFORE UPDATE ON public.restore_drills
  FOR EACH ROW EXECUTE FUNCTION public.restore_drills_keep_history();

-- NOT DELETED DIRECTLY. A policy, run or drill goes only with its environment or project (a cascade,
-- which fires this at trigger depth 2 or more, from the foreign key's own trigger). A DELETE statement
-- naming these tables fires it at depth 1 and is refused, on every role: a policy is `removed`, and
-- there is no retention pass to make room for (the schema file's RETENTION).
CREATE OR REPLACE FUNCTION public.backup_keep_history_on_delete()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION '%: backup history is kept; it goes only with its environment', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;

DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['backup_policies', 'restore_runs', 'restore_drills']) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_keep_history_on_delete ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_keep_history_on_delete BEFORE DELETE ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.backup_keep_history_on_delete()', tbl);
  END LOOP;
END $$;

-- ROW SECURITY. Org-bounded reads, the projects/jobs arm (NULL GUCs deny). The app role writes
-- nothing: policies, runs and drills are written by the backup executor on the service role, and a
-- request reaches it through the approval path, never as a row the caller inserts. The write grants
-- are revoked so an attempt fails loudly. ENABLE first; not FORCEd, as no table here is.
DO $$
DECLARE tbl TEXT;
BEGIN
  FOR tbl IN SELECT unnest(ARRAY['backup_policies', 'restore_runs', 'restore_drills']) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS owner_all ON public.%I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS org_read ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY org_read ON public.%I FOR SELECT
         USING (org_id = current_setting(''app.current_org'', true)::uuid
                OR org_id = current_setting(''app.current_owner'', true)::uuid)', tbl);
  END LOOP;
END $$;

-- The top-of-file GRANT re-runs on every migrate, so these REVOKEs must stay below it.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.backup_policies FROM alethia_app';
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.restore_runs FROM alethia_app';
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.restore_drills FROM alethia_app';
  END IF;
END $$;

-- ── The preview table (GP-D2-04, #10693; lib/db/schema/previews.ts) ──────────────────────────────────
--
-- THE ORG IS THE DATABASE'S COPY, as for deployments, upgrades and backups: previews take org_id from
-- their project (derive_component_org_id), and a project that changes org takes its rows along.
DROP TRIGGER IF EXISTS previews_derive_org_id ON public.previews;
CREATE TRIGGER previews_derive_org_id BEFORE INSERT OR UPDATE OF project_id, org_id ON public.previews
  FOR EACH ROW EXECUTE FUNCTION public.derive_component_org_id();

CREATE OR REPLACE FUNCTION public.propagate_project_org_id_to_previews()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.previews SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_propagate_org_id_to_previews ON public.projects;
CREATE TRIGGER projects_propagate_org_id_to_previews
  AFTER UPDATE OF org_id ON public.projects
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_project_org_id_to_previews();

-- THE TARGET IS BOUND ON INSERT. RLS checks org_id only; nothing there ties the ids to each other.
-- The environment must be one of the project's and not a production one (previews run on the
-- non-production cluster, R-28). The cluster must be the project's (a namespace environment on a shared
-- fabric runs on the fabric's cluster, whose row another environment owns). The pull request must be a
-- GitHub App pull request of the project's org, and the copied repository id, number and fork flag must
-- be its own. Cluster and pull request must exist when the row is written: NULL only ever arrives later,
-- by their deletion (ON DELETE SET NULL). previews_keep_history refuses any later change of these
-- columns. Definer rights, because the pull request and its repository are read under their own RLS
-- (the executor writes on the service role; the lookup must not depend on the caller's GUCs); every
-- read is bounded to the project's own org.
CREATE OR REPLACE FUNCTION public.previews_bind()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                  WHERE e.id = NEW.environment_id AND e.project_id = NEW.project_id
                    AND e.stage <> 'production') THEN
    RAISE EXCEPTION 'previews: environment % is not a non-production environment of project %', NEW.environment_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cluster_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.project_cluster c
                  WHERE c.id = NEW.cluster_id AND c.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'previews: cluster % is not a cluster of project %', NEW.cluster_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- The git App tables are GitHub's (git_installations has no provider column).
  IF NEW.git_provider <> 'github' OR NEW.pull_request_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.git_pull_requests pr
         JOIN public.git_installation_repos r ON r.id = pr.repo_id
         JOIN public.projects p ON p.id = NEW.project_id
        WHERE pr.id = NEW.pull_request_id AND pr.org_id = p.org_id AND r.org_id = p.org_id
          AND r.provider_repo_id = NEW.provider_repo_id AND pr.number = NEW.pull_request_number
          AND pr.is_fork = NEW.is_fork) THEN
    RAISE EXCEPTION 'previews: pull request % is not pull request #% of repository % in this org, as copied', NEW.pull_request_id, NEW.pull_request_number, NEW.provider_repo_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS previews_bind ON public.previews;
CREATE TRIGGER previews_bind
  BEFORE INSERT ON public.previews
  FOR EACH ROW EXECUTE FUNCTION public.previews_bind();

-- HISTORY IS KEPT: a PREVIEW. On every UPDATE:
--   * What was opened (project, environment, repository and pull request identity, branch, fork, own
--     database, namespace, cluster name, opener, hard cap, created_at) is immutable: everything except
--     the mutable list. A column added later is immutable until put on it on purpose.
--   * The cluster and the pull request may only be cleared, by their deletion. A live preview that
--     loses its cluster is ended here as torn_down / cluster_removed, by the system.
--   * The URL and the cost line reference are set once.
--   * A change of expires_at records who made it (ttl_extended_at moves with it); the CHECKs keep it
--     within the hard cap.
--   * A final preview is frozen: only org_id and the pruning of its references may touch it.
CREATE OR REPLACE FUNCTION public.previews_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['org_id', 'cluster_id', 'pull_request_id', 'head_sha', 'last_deployed_at',
    'url_host', 'cost_line_ref', 'state', 'live_at', 'asleep_since', 'expires_at', 'ttl_extended_at',
    'ttl_extended_actor_kind', 'ttl_extended_actor_id', 'ttl_extended_via', 'ttl_extended_client',
    'ttl_extended_credential_ref', 'provision_job_id', 'teardown_job_id', 'teardown_actor_kind',
    'teardown_actor_id', 'teardown_via', 'teardown_client', 'teardown_credential_ref', 'end_reason',
    'end_detail', 'ended_at', 'updated_at'];
  refs CONSTANT text[] := ARRAY['org_id', 'cluster_id', 'pull_request_id', 'provision_job_id',
    'teardown_job_id', 'updated_at'];
  live CONSTANT text[] := ARRAY['requested', 'provisioning', 'live', 'asleep', 'expiring'];
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF (n - mutable) IS DISTINCT FROM (o - mutable) THEN
    RAISE EXCEPTION 'previews: preview % keeps what was opened; open a new preview instead', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.backup_ref_moved(o, n, 'cluster_id', false) OR public.backup_ref_moved(o, n, 'pull_request_id', false) THEN
    RAISE EXCEPTION 'previews: preview % cannot move to another cluster or pull request', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cluster_id IS NOT NULL AND NEW.cluster_id IS NULL AND OLD.state = ANY (live) THEN
    NEW.state := 'torn_down';
    NEW.asleep_since := NULL;
    NEW.end_reason := 'cluster_removed';
    NEW.end_detail := NULL;
    NEW.ended_at := now();
    NEW.teardown_actor_kind := 'system';
    NEW.teardown_actor_id := '00000000-0000-0000-0000-000000000001';
    NEW.teardown_via := 'runner';
    NEW.teardown_client := NULL;
    NEW.teardown_credential_ref := NULL;
    RETURN NEW;
  END IF;
  IF (OLD.url_host IS NOT NULL AND NEW.url_host IS DISTINCT FROM OLD.url_host)
     OR (OLD.cost_line_ref IS NOT NULL AND NEW.cost_line_ref IS DISTINCT FROM OLD.cost_line_ref) THEN
    RAISE EXCEPTION 'previews: preview % keeps its URL and its cost line reference', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at AND NEW.ttl_extended_at IS NOT DISTINCT FROM OLD.ttl_extended_at THEN
    RAISE EXCEPTION 'previews: preview % records who changed its time to live', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.state = ANY (live)) AND (
       (n - refs) IS DISTINCT FROM (o - refs)
       OR public.backup_ref_moved(o, n, 'provision_job_id', false)
       OR public.backup_ref_moved(o, n, 'teardown_job_id', false)) THEN
    RAISE EXCEPTION 'previews: preview % is finished (%) and is kept as it ended', OLD.id, OLD.state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS previews_keep_history ON public.previews;
CREATE TRIGGER previews_keep_history
  BEFORE UPDATE ON public.previews
  FOR EACH ROW EXECUTE FUNCTION public.previews_keep_history();

-- NOT DELETED DIRECTLY. A preview goes only with its environment or project (a cascade, which fires
-- this at trigger depth 2 or more, from the foreign key's own trigger). A DELETE statement naming the
-- table fires it at depth 1 and is refused, on every role: a preview ends as `torn_down`, and there is
-- no retention pass to make room for (the schema file's RETENTION). Shares the backup tables' function.
DROP TRIGGER IF EXISTS previews_keep_history_on_delete ON public.previews;
CREATE TRIGGER previews_keep_history_on_delete BEFORE DELETE ON public.previews
  FOR EACH ROW EXECUTE FUNCTION public.backup_keep_history_on_delete();

-- ROW SECURITY. Org-bounded reads, the projects/jobs arm (NULL GUCs deny). The app role writes
-- nothing: previews are written by the preview executor on the service role, reacting to the git App's
-- events and to requests that reach it through the job path. The write grants are revoked so an
-- attempt fails loudly. ENABLE first; not FORCEd, as no table here is.
DO $$
BEGIN
  ALTER TABLE public.previews ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_all ON public.previews;
  DROP POLICY IF EXISTS org_read ON public.previews;
  CREATE POLICY org_read ON public.previews FOR SELECT
    USING (org_id = current_setting('app.current_org', true)::uuid
           OR org_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- The top-of-file GRANT re-runs on every migrate, so this REVOKE must stay below it.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.previews FROM alethia_app';
  END IF;
END $$;

-- ── Secret environment variables (GP-D1-07, #10684; lib/db/schema/service-secret-env.ts) ─────────────
--
-- References only: no column can hold a value, and `ref` is a generated column the database computes
-- under the row's own environment (see the schema file). What this section adds is the org, the binding
-- of the ids to each other, the history rules and row security.
--
-- THE ORG IS THE DATABASE'S COPY, as for previews: taken from the project (derive_component_org_id),
-- and carried along when a project changes org.
DROP TRIGGER IF EXISTS service_secret_env_derive_org_id ON public.service_secret_env;
CREATE TRIGGER service_secret_env_derive_org_id BEFORE INSERT OR UPDATE OF project_id, org_id ON public.service_secret_env
  FOR EACH ROW EXECUTE FUNCTION public.derive_component_org_id();

CREATE OR REPLACE FUNCTION public.propagate_project_org_id_to_service_secret_env()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  UPDATE public.service_secret_env SET org_id = NEW.org_id
   WHERE project_id = NEW.id AND org_id IS DISTINCT FROM NEW.org_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_propagate_org_id_to_service_secret_env ON public.projects;
CREATE TRIGGER projects_propagate_org_id_to_service_secret_env
  AFTER UPDATE OF org_id ON public.projects
  FOR EACH ROW WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION public.propagate_project_org_id_to_service_secret_env();

-- THE IDS ARE BOUND ON INSERT. Row security checks org_id only, and nothing there ties the ids to each
-- other. The environment must belong to the project, and the service must exist under that name in
-- that environment when the row is written. Because the org comes from the project and the reference
-- comes from the environment, a row can never name another org's environment or another
-- environment's path. service_secret_env_keep_history refuses any later change of these columns.
-- Definer rights, so the lookup does not depend on the caller's GUCs; every read is bounded to the
-- row's own project.
CREATE OR REPLACE FUNCTION public.service_secret_env_bind()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE
  project_org uuid;
  scope_org text := nullif(current_setting('app.current_org', true), '');
  scope_owner text := nullif(current_setting('app.current_owner', true), '');
BEGIN
  -- A scoped caller (the app role sets these GUCs) may only bind a project of its own org. This is
  -- checked first and answered as the policy would answer, so that the lookups below tell a caller
  -- nothing about another org's environments or service names. The service role sets no GUCs and
  -- skips this check; the policy then bounds it as usual.
  IF scope_org IS NOT NULL OR scope_owner IS NOT NULL THEN
    SELECT p.org_id INTO project_org FROM public.projects p WHERE p.id = NEW.project_id;
    IF project_org IS NULL
       OR NOT (project_org::text IS NOT DISTINCT FROM scope_org OR project_org::text IS NOT DISTINCT FROM scope_owner) THEN
      RAISE EXCEPTION 'new row violates row-level security policy for table "service_secret_env"'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_environments e
                  WHERE e.id = NEW.environment_id AND e.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'service_secret_env: environment % is not an environment of project %', NEW.environment_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.project_services s
                  WHERE s.project_id = NEW.project_id AND s.environment_id = NEW.environment_id
                    AND s.name = NEW.service_name) THEN
    RAISE EXCEPTION 'service_secret_env: environment % of project % has no service of that name', NEW.environment_id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS service_secret_env_bind ON public.service_secret_env;
CREATE TRIGGER service_secret_env_bind
  BEFORE INSERT ON public.service_secret_env
  FOR EACH ROW EXECUTE FUNCTION public.service_secret_env_bind();

-- HISTORY AND TIMES, by the database. On INSERT and on every UPDATE:
--   * The identity (project, environment, service, variable, store, who declared it, created_at) is
--     immutable: everything except the mutable list. A column added later stays immutable until it is
--     put on the list on purpose. `ref` is generated, so it cannot be written; it is left out of the
--     comparison because a BEFORE trigger does not see its new value.
--   * The times are stamped here and never taken from the writer. The first version sets
--     `first_set_at`, and each later change of version sets `rotated_at`. A write that leaves the
--     version as it is keeps both times and the writer's columns unchanged.
--   * Once set, a version never goes back to NULL. To clear a secret, delete its row.
-- The CHECKs require a writer whenever there is a version.
CREATE OR REPLACE FUNCTION public.service_secret_env_keep_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['org_id', 'ref', 'version', 'first_set_at', 'rotated_at',
    'set_actor_kind', 'set_actor_id', 'set_via', 'set_client', 'set_credential_ref', 'updated_at'];
  setter CONSTANT text[] := ARRAY['set_actor_kind', 'set_actor_id', 'set_via', 'set_client', 'set_credential_ref'];
  o jsonb;
  n jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.first_set_at := CASE WHEN NEW.version IS NULL THEN NULL ELSE now() END;
    NEW.rotated_at := NULL;
    RETURN NEW;
  END IF;
  o := to_jsonb(OLD);
  n := to_jsonb(NEW);
  IF (n - mutable) IS DISTINCT FROM (o - mutable) THEN
    RAISE EXCEPTION 'service_secret_env: variable % keeps its service, name and store; declare a new one instead', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.version IS NOT NULL AND NEW.version IS NULL THEN
    RAISE EXCEPTION 'service_secret_env: variable % keeps its version once set; delete the row to remove it', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version THEN
    IF OLD.version IS NULL THEN
      NEW.first_set_at := now();
      NEW.rotated_at := NULL;
    ELSE
      NEW.first_set_at := OLD.first_set_at;
      NEW.rotated_at := now();
    END IF;
  ELSE
    IF (SELECT jsonb_object_agg(k, n -> k) FROM unnest(setter) k)
       IS DISTINCT FROM (SELECT jsonb_object_agg(k, o -> k) FROM unnest(setter) k) THEN
      RAISE EXCEPTION 'service_secret_env: variable % records a writer only with a new version', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.first_set_at := OLD.first_set_at;
    NEW.rotated_at := OLD.rotated_at;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS service_secret_env_keep_history ON public.service_secret_env;
CREATE TRIGGER service_secret_env_keep_history
  BEFORE INSERT OR UPDATE ON public.service_secret_env
  FOR EACH ROW EXECUTE FUNCTION public.service_secret_env_keep_history();

-- ROW SECURITY. Org-bounded for reads AND writes, in the projects/jobs arm (NULL GUCs deny). The app
-- role keeps its write grants because the executor is the console: the design save declares a
-- variable and the write-only action records a version. The policy's WITH CHECK runs after the BEFORE
-- triggers, so a write that names another tenant's project arrives carrying that tenant's org and is
-- refused. Which member may write is decided by the PDP before any write: `project:edit` to declare,
-- and `project:deploy` to set or rotate a value (see the schema file). ENABLE first; not FORCEd, as no
-- table here is.
DO $$
BEGIN
  ALTER TABLE public.service_secret_env ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_all ON public.service_secret_env;
  CREATE POLICY owner_all ON public.service_secret_env FOR ALL
    USING (org_id = current_setting('app.current_org', true)::uuid
           OR org_id = current_setting('app.current_owner', true)::uuid)
    WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
           OR org_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- ── activity_last_seen: a person's own "seen up to here" mark (#10665, DECISIONS A-36) ──────────────
-- USER **AND** ORG, like elench_drafts: a mark is the person's own, so an owner or admin of the org does
-- not read a member's mark, and the person's mark in another org is invisible here. Community/personal:
-- org_id == user id == current_owner, so this is the same row set. Unset GUCs are NULL, and NULL denies.
-- ENABLE first — without it the policy is inert. Not FORCEd, as no table here is: the writer
-- (lib/events/last-seen.ts) runs on the service role and names both columns explicitly. The new columns
-- on authz_activity_log need nothing here: its org-scoped SELECT policy and WORM trigger above cover
-- every column of the row.
DO $$
BEGIN
  ALTER TABLE public.activity_last_seen ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_only ON public.activity_last_seen;
  CREATE POLICY owner_only ON public.activity_last_seen FOR ALL
    USING (user_id = current_setting('app.current_owner', true)::uuid
           AND org_id = current_setting('app.current_org', true)::uuid)
    WITH CHECK (user_id = current_setting('app.current_owner', true)::uuid
           AND org_id = current_setting('app.current_org', true)::uuid);
END $$;

-- ── grants: everything a grant references belongs to the grant's own organization ──────────────
-- A grant row names an org (org_id) and up to three other things: a ROLE, a TEAM principal and a
-- scoped RESOURCE. Each of those is itself owned by an org, and the invariant is that it is the
-- SAME org: a custom role of this org or a built-in role, a team of this org, a resource of this
-- org. The two write boundaries (app/server/actions/grants.ts, app/api/cli/grants) check this
-- before inserting and return a named refusal (lib/authz/grant-binding.ts); this trigger is the
-- backstop for every other writer, so the property does not depend on a writer remembering it.
--
-- ONE DEFINITION, THREE READERS. `grant_org_binding_violation` is what the trigger raises on, what
-- the write boundaries ask before inserting, and what the community PDP (matchingGrants) and the
-- ee OpenFGA writer (backfill / resyncRole / syncScopedGrant) filter ALLOW rows through. A row
-- stored before this trigger existed, or one whose resource later moved to another org, therefore
-- confers nothing in either engine instead of depending on having been refused at write time.
--
-- WHAT IT RETURNS: NULL when the row is bound, else the reason — 'foreign_role', 'foreign_team'
-- or 'foreign_resource'. The resource arm reads the SCOPABLE kinds (the `PARENTS` table in
-- lib/authz/fga-hierarchy.ts; tests/integration/grant-org-binding.test.ts fails if a kind there is
-- not refused on an unknown id). A scoped id there that resolves to no row of this org (an unknown
-- id, a managed runner, a catalog connector — the catalog is global, so no org owns one) is
-- 'foreign_resource'. The grant's own org id is accepted as a scope: it is the hierarchy root the
-- community PDP walks to. Not resource-checked: a NULL id (org-wide), and a kind that is not
-- scopable — the write boundaries refuse those (`parseGrantResource`), both engines read a stored
-- one as conferring nothing (#4584), and none names another org's object. A user principal is not
-- org-owned; membership is checked separately (`lacksActiveMembership`, the PDPs' member arm).
--
-- DEFINER RIGHTS, `row_security = off` and a pinned search_path, for the reason
-- set_org_id_from_project gives: the lookups must see the one row an id names whatever the
-- writer's RLS scope, or "not visible" would read as "not owned". They return only an org id or a
-- reason code; the service role owns them.
--
-- EXISTING ROWS. A BEFORE trigger never re-reads stored rows, so creating it cannot fail migrate.
-- It fires on INSERT and on an UPDATE of a column it reads, plus `effect` — a stored unbound DENY
-- must not become an ALLOW by an update (not permission_key, which lib/authz/seed.ts renames in
-- place).
--
-- EXECUTE is revoked from PUBLIC on the two lookup functions (they answer for any id); not on the
-- trigger function, by this file's rule for trigger functions (the note after
-- project_environments_require_one_default()).
CREATE OR REPLACE FUNCTION public.authz_resource_org_id(p_type TEXT, p_id UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
  SELECT CASE p_type
    WHEN 'project' THEN (SELECT p.org_id FROM public.projects p WHERE p.id = p_id)
    WHEN 'runner' THEN (SELECT r.org_id FROM public.runners r WHERE r.id = p_id)
    WHEN 'cloud_identity' THEN (SELECT c.org_id FROM public.cloud_identities c WHERE c.id = p_id)
  END
$$;
REVOKE EXECUTE ON FUNCTION public.authz_resource_org_id(TEXT, UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.grant_org_binding_violation(
  p_org UUID,
  p_principal_type TEXT,
  p_principal_id UUID,
  p_role UUID,
  p_resource_type TEXT,
  p_resource_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  IF p_role IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.role r
    WHERE r.id = p_role
      AND ((r.organization_id IS NULL AND r.is_builtin) OR r.organization_id = p_org)
  ) THEN
    RETURN 'foreign_role';
  END IF;
  IF p_principal_type = 'team' AND NOT EXISTS (
    SELECT 1 FROM public.team t WHERE t.id = p_principal_id AND t.organization_id = p_org
  ) THEN
    RETURN 'foreign_team';
  END IF;
  IF p_resource_id IS NOT NULL
     AND p_resource_type IN ('project', 'runner', 'cloud_identity', 'connector')
     AND p_resource_id IS DISTINCT FROM p_org
     AND public.authz_resource_org_id(p_resource_type, p_resource_id) IS DISTINCT FROM p_org THEN
    RETURN 'foreign_resource';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.grant_org_binding_violation(UUID, TEXT, UUID, UUID, TEXT, UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.grants_enforce_org_binding()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE reason TEXT;
BEGIN
  reason := public.grant_org_binding_violation(
    NEW.org_id, NEW.principal_type, NEW.principal_id, NEW.role_id, NEW.resource_type, NEW.resource_id);
  IF reason IS NOT NULL THEN
    -- The text carries the reason code only, never a value read with definer rights.
    RAISE EXCEPTION 'grant references something outside its organization (%)', reason
      USING ERRCODE = 'check_violation', CONSTRAINT = 'grants_org_binding';
  END IF;
  RETURN NEW;
END;
$$;
-- No REVOKE on this trigger function, for the reason stated after
-- project_environments_require_one_default(): `RETURNS TRIGGER` cannot be called directly, and
-- the EXECUTE check happens at CREATE TRIGGER, so the file relies on the default grant for every
-- trigger function.

DROP TRIGGER IF EXISTS grants_org_binding ON public.grants;
CREATE TRIGGER grants_org_binding
  BEFORE INSERT OR UPDATE OF org_id, principal_type, principal_id, effect, role_id, resource_type, resource_id
  ON public.grants
  FOR EACH ROW EXECUTE FUNCTION public.grants_enforce_org_binding();

-- ── Break-glass (privileged incident recovery) — the most security-sensitive surface ─────────────
-- All three tables are SERVICE-ROLE ONLY: RLS is enabled with NO app policy (the cli_logins /
-- runner_usage_sessions idiom), so the least-privilege alethia_app role — the one behind every
-- customer request and the tofu-state proxy — can neither read nor write them. Break-glass code
-- reaches them exclusively through getServiceDb() behind the ALETHIA_BREAKGLASS_ENABLED +
-- BREAKGLASS_OPERATORS gate. Defense in depth: even if a bug handed alethia_app one of these tables,
-- RLS denies it.
ALTER TABLE public.breakglass_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.breakglass_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.breakglass_approval ENABLE ROW LEVEL SECURITY;

-- breakglass_audit is APPEND-ONLY and must stay immutable even against the service role (a
-- compromised/rogue operator path or a careless migration). The customer audit_log relies on RLS
-- alone (SELECT/INSERT policies, no UPDATE/DELETE) — that only binds the app role, NOT the
-- BYPASSRLS service role that break-glass uses. So we add a trigger-based WORM guard: any UPDATE,
-- DELETE, or TRUNCATE raises, regardless of the caller's role. (A superuser could still deliberately
-- DISABLE the trigger or flip session_replication_role — that is an out-of-band, itself-auditable act,
-- not something reachable from application code; this closes the in-app tamper path.) The append
-- INSERT path is unaffected, so the write-before-act invariant still works.
CREATE OR REPLACE FUNCTION public.breakglass_audit_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'breakglass_audit is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS breakglass_audit_no_mutate ON public.breakglass_audit;
CREATE TRIGGER breakglass_audit_no_mutate
  BEFORE UPDATE OR DELETE ON public.breakglass_audit
  FOR EACH ROW EXECUTE FUNCTION public.breakglass_audit_immutable();

DROP TRIGGER IF EXISTS breakglass_audit_no_truncate ON public.breakglass_audit;
CREATE TRIGGER breakglass_audit_no_truncate
  BEFORE TRUNCATE ON public.breakglass_audit
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakglass_audit_immutable();

-- Belt-and-braces: revoke UPDATE/DELETE/TRUNCATE from PUBLIC and the app role outright, so the
-- privilege isn't even granted (the trigger is the hard stop; this removes the grant too).
REVOKE UPDATE, DELETE, TRUNCATE ON public.breakglass_audit FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.breakglass_audit FROM alethia_app';
    -- The app role has no business touching any break-glass table at all.
    EXECUTE 'REVOKE ALL ON public.breakglass_session, public.breakglass_audit, public.breakglass_approval FROM alethia_app';
  END IF;
END $$;

-- ── Platform-operator plane (Enterprise contracts + their audit) ─────────────────────────────────
-- SERVICE-ROLE ONLY, exactly like break-glass: RLS is enabled with NO app policy, so the
-- least-privilege alethia_app role (the one behind every customer request) can neither read nor
-- write these. They are written solely by the staff app (apps/admin) over the service connection;
-- the console never touches them (it only owns the migration).
ALTER TABLE public.enterprise_contract ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_audit      ENABLE ROW LEVEL SECURITY;

-- platform_audit is APPEND-ONLY (WORM). Unlike authz_activity_log this log has NO retention GC —
-- there is no legitimate deleter — so the trigger is ABSOLUTE (the breakglass_audit pattern):
-- UPDATE, DELETE and TRUNCATE are always rejected. Triggers are NOT bypassed by BYPASSRLS, so the
-- row is immutable even against the service role that writes it. INSERT is untouched, so the
-- attempt/result append path keeps working.
CREATE OR REPLACE FUNCTION public.platform_audit_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'platform_audit is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS platform_audit_no_mutate ON public.platform_audit;
CREATE TRIGGER platform_audit_no_mutate
  BEFORE UPDATE OR DELETE ON public.platform_audit
  FOR EACH ROW EXECUTE FUNCTION public.platform_audit_immutable();

DROP TRIGGER IF EXISTS platform_audit_no_truncate ON public.platform_audit;
CREATE TRIGGER platform_audit_no_truncate
  BEFORE TRUNCATE ON public.platform_audit
  FOR EACH STATEMENT EXECUTE FUNCTION public.platform_audit_immutable();

-- Belt-and-braces: strip the mutation grants outright, and keep the app role out of both tables.
REVOKE UPDATE, DELETE, TRUNCATE ON public.platform_audit FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.enterprise_contract, public.platform_audit FROM alethia_app';
  END IF;
END $$;

-- ── Inspector access to the e-shop records (#9136; Наредба Н-18, чл. 52с, ал. 3) ───────────────────
-- SERVICE-ROLE ONLY, like the platform tables above: RLS on with NO app policy, every grant revoked
-- from the app role. lib/inspector/ reads and writes both tables through the service connection.
--
-- inspector_read_log is APPEND-ONLY for every role, the service role included (triggers are not
-- bypassed by BYPASSRLS): UPDATE, DELETE and TRUNCATE are always rejected. There is no retention GC —
-- the log is the record of what an authority saw, kept with the accounting records it was read from.
--
-- inspector_grant is never deleted (its read log references it), and once recorded only its one-time
-- revocation may change it: revoked_at and revoked_by, from NULL to a value, together. Every other
-- column — the person, the authority, the reference, the expiry — is fixed, so a grant cannot be
-- quietly extended or re-pointed at someone else; a longer procedure is a new grant.
ALTER TABLE public.inspector_grant    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspector_read_log ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.inspector_read_log_worm()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inspector_read_log is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS inspector_read_log_no_mutate ON public.inspector_read_log;
CREATE TRIGGER inspector_read_log_no_mutate
  BEFORE UPDATE OR DELETE ON public.inspector_read_log
  FOR EACH ROW EXECUTE FUNCTION public.inspector_read_log_worm();

DROP TRIGGER IF EXISTS inspector_read_log_no_truncate ON public.inspector_read_log;
CREATE TRIGGER inspector_read_log_no_truncate
  BEFORE TRUNCATE ON public.inspector_read_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.inspector_read_log_worm();

CREATE OR REPLACE FUNCTION public.inspector_grant_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoked_by IS NOT NULL
     AND (NEW.id, NEW.email, NEW.person_name, NEW.authority, NEW.authority_reference, NEW.expires_at,
          NEW.granted_by, NEW.created_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.email, OLD.person_name, OLD.authority, OLD.authority_reference, OLD.expires_at,
          OLD.granted_by, OLD.created_at)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'inspector_grant is fixed once recorded; only its one-time revocation may be set: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS inspector_grant_fixed ON public.inspector_grant;
CREATE TRIGGER inspector_grant_fixed
  BEFORE UPDATE OR DELETE ON public.inspector_grant
  FOR EACH ROW EXECUTE FUNCTION public.inspector_grant_guard();

DROP TRIGGER IF EXISTS inspector_grant_no_truncate ON public.inspector_grant;
CREATE TRIGGER inspector_grant_no_truncate
  BEFORE TRUNCATE ON public.inspector_grant
  FOR EACH STATEMENT EXECUTE FUNCTION public.inspector_grant_guard();

REVOKE UPDATE, DELETE, TRUNCATE ON public.inspector_read_log FROM PUBLIC;
REVOKE DELETE, TRUNCATE ON public.inspector_grant FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.inspector_grant, public.inspector_read_log FROM alethia_app';
  END IF;
END $$;

-- ── Test organizations (#7985) ────────────────────────────────────────────────────────────────────
-- SERVICE-ROLE ONLY, like the platform tables above: RLS on with NO app policy, and every grant
-- revoked from the app role. A row is the staff-only test-organization flag plus the phantom usage
-- the gates add (lib/db/schema/test-org.ts). Nothing a customer request runs as may read it — a
-- member must not learn the flag from a query — or write it — a member who could insert a row could
-- give their own org phantom counts, or, worse, flag it and reach the plan switcher's write path.
ALTER TABLE public.test_organization ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.test_organization FROM alethia_app';
  END IF;
END $$;

-- ── The entitlements ledger: entitlement_grant ────────────────────────────────────────────────────
-- SERVICE-ROLE ONLY, the plan_gift idiom: RLS on with NO app policy, and every grant revoked from the
-- app role. A grant can hand an organization a paid feature, and an incident switch-off carries staff's
-- reason; nothing a customer request runs as may read or write one (lib/db/schema/entitlement-grant.ts).
--
-- A grant is fixed once recorded. The service role bypasses RLS, so this trigger is what stands between
-- it and a rewritten record: the one UPDATE admitted is the one-time revocation (revoked_at, revoked_by
-- and revoked_reason, from NULL to values, together, every other column unchanged), so a grant cannot be
-- quietly extended, widened or re-pointed — a longer one is a new grant. A DELETE is admitted only when
-- the organization itself is gone, which is the ON DELETE CASCADE from `organization` (the RI trigger
-- runs after the parent row is deleted, so the parent is no longer visible to this check). TRUNCATE is
-- always refused.
ALTER TABLE public.entitlement_grant ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.entitlement_grant_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_LEVEL = 'ROW'
     AND NOT EXISTS (SELECT 1 FROM public.organization WHERE id = OLD.organization_id)
  THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
     AND NEW.revoked_by IS NOT NULL AND NEW.revoked_reason IS NOT NULL
     AND (NEW.id, NEW.organization_id, NEW.feature_key, NEW.effect, NEW.amount, NEW.source, NEW.source_ref,
          NEW.incident, NEW.catalog_line, NEW.catalog_version, NEW.valid_from, NEW.valid_until, NEW.reason,
          NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.organization_id, OLD.feature_key, OLD.effect, OLD.amount, OLD.source, OLD.source_ref,
          OLD.incident, OLD.catalog_line, OLD.catalog_version, OLD.valid_from, OLD.valid_until, OLD.reason,
          OLD.created_by, OLD.created_at)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'entitlement_grant is fixed once recorded; only its one-time revocation may be set: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS entitlement_grant_fixed ON public.entitlement_grant;
CREATE TRIGGER entitlement_grant_fixed
  BEFORE UPDATE OR DELETE ON public.entitlement_grant
  FOR EACH ROW EXECUTE FUNCTION public.entitlement_grant_guard();

DROP TRIGGER IF EXISTS entitlement_grant_no_truncate ON public.entitlement_grant;
CREATE TRIGGER entitlement_grant_no_truncate
  BEFORE TRUNCATE ON public.entitlement_grant
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement_grant_guard();

-- A grant recorded or revoked is a change to what the organization holds: NOTIFY the `billing` topic
-- (notify_billing_change, above), so every console process drops its cached answer for the org at
-- once (lib/alerts/plan-gate.ts listenForPlanChanges) and the org's open billing pages refetch.
DROP TRIGGER IF EXISTS entitlement_grant_notify_change ON public.entitlement_grant;
CREATE TRIGGER entitlement_grant_notify_change
  AFTER INSERT OR UPDATE ON public.entitlement_grant
  FOR EACH ROW EXECUTE FUNCTION public.notify_billing_change();

REVOKE TRUNCATE ON public.entitlement_grant FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.entitlement_grant FROM alethia_app';
  END IF;
END $$;

-- ── Entitlement experiments: entitlement_experiment, entitlement_experiment_assignment ─────────────
-- SERVICE-ROLE ONLY, the entitlement_grant idiom (lib/db/schema/entitlement-experiment.ts).
--
-- An experiment's definition is fixed once recorded: the feature, the treatment, the arms, the salt and
-- who is eligible never change, because an organization's arm was decided from them. Only its state
-- moves, forward (draft → running → stopped), with its started/stopped instants. It is never deleted.
--
-- An assignment is append-only: an arm is never changed, so a change of weights never reshuffles
-- anyone. It goes only with its organization (the ON DELETE CASCADE from `organization`; the guard
-- admits a DELETE once the organization is gone, as entitlement_grant_guard does).
ALTER TABLE public.entitlement_experiment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entitlement_experiment_assignment ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.entitlement_experiment_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.id, NEW.key, NEW.feature_key, NEW.effect, NEW.amount, NEW.arms, NEW.salt, NEW.eligibility,
          NEW.touches_price, NEW.excludes_eu_consumers, NEW.reason, NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.key, OLD.feature_key, OLD.effect, OLD.amount, OLD.arms, OLD.salt, OLD.eligibility,
          OLD.touches_price, OLD.excludes_eu_consumers, OLD.reason, OLD.created_by, OLD.created_at)
     AND ((OLD.state = 'draft' AND NEW.state IN ('draft', 'running', 'stopped'))
          OR (OLD.state = 'running' AND NEW.state IN ('running', 'stopped'))
          OR (OLD.state = 'stopped' AND NEW.state = 'stopped'
              AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at
              AND NEW.stopped_at IS NOT DISTINCT FROM OLD.stopped_at))
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'entitlement_experiment is fixed once recorded; only its state may move forward: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS entitlement_experiment_fixed ON public.entitlement_experiment;
CREATE TRIGGER entitlement_experiment_fixed
  BEFORE UPDATE OR DELETE ON public.entitlement_experiment
  FOR EACH ROW EXECUTE FUNCTION public.entitlement_experiment_guard();

DROP TRIGGER IF EXISTS entitlement_experiment_no_truncate ON public.entitlement_experiment;
CREATE TRIGGER entitlement_experiment_no_truncate
  BEFORE TRUNCATE ON public.entitlement_experiment
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement_experiment_guard();

CREATE OR REPLACE FUNCTION public.entitlement_experiment_assignment_worm()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_LEVEL = 'ROW'
     AND NOT EXISTS (SELECT 1 FROM public.organization WHERE id = OLD.organization_id)
  THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'entitlement_experiment_assignment is append-only: % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS entitlement_experiment_assignment_no_mutate ON public.entitlement_experiment_assignment;
CREATE TRIGGER entitlement_experiment_assignment_no_mutate
  BEFORE UPDATE OR DELETE ON public.entitlement_experiment_assignment
  FOR EACH ROW EXECUTE FUNCTION public.entitlement_experiment_assignment_worm();

DROP TRIGGER IF EXISTS entitlement_experiment_assignment_no_truncate ON public.entitlement_experiment_assignment;
CREATE TRIGGER entitlement_experiment_assignment_no_truncate
  BEFORE TRUNCATE ON public.entitlement_experiment_assignment
  FOR EACH STATEMENT EXECUTE FUNCTION public.entitlement_experiment_assignment_worm();

REVOKE TRUNCATE ON public.entitlement_experiment, public.entitlement_experiment_assignment FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.entitlement_experiment, public.entitlement_experiment_assignment FROM alethia_app';
  END IF;
END $$;

-- ── The board's topics (#6119): `environments` and `addons`. ──────────────────────────────────────
-- At the END of this file because it reads project_component_tables(), defined above, and reuses
-- emit_change() / notify_change() from the real-time block near the top.
-- What the Architecture board shows that changes without the viewer acting: an environment's
-- lifecycle, its components' lifecycles (the node states), its BYO IaC module, its described chart
-- workloads, and its add-ons' install/health/sync. Same contract as the jobs triggers above:
-- identifiers only, an UPDATE fires only when a column the board renders CHANGED.
--
-- ROUTING (lib/realtime/routing.ts): both topics route on the ORG arm only, filtered through the
-- PDP's `view` on the row's project. Their RLS owner arm is the PROJECT's owner
-- (`projects.user_id = current_owner`), not a column of these rows — project_environments.user_id
-- is its creator, which is not an RLS arm — so `u` is carried but never used as a route.

-- project_environments and project_fabrics carry id, org_id, user_id and project_id: the jobs-shaped
-- notifier fits. Not listed (heartbeat-like or not on the board): the heal/reap counters and
-- timestamps, cost_cap, namespace, region, last_deployed_at, created_at, updated_at.
DROP TRIGGER IF EXISTS project_environments_notify_change_upd ON public.project_environments;
CREATE TRIGGER project_environments_notify_change_upd
  AFTER UPDATE ON public.project_environments
  FOR EACH ROW WHEN (
    (OLD.status, OLD.name, OLD.stage, OLD.is_default, OLD.fabric_id, OLD.placement_mode,
     OLD.lifecycle, OLD.expires_at, OLD.deployed_config_hash)
    IS DISTINCT FROM
    (NEW.status, NEW.name, NEW.stage, NEW.is_default, NEW.fabric_id, NEW.placement_mode,
     NEW.lifecycle, NEW.expires_at, NEW.deployed_config_hash)
  )
  EXECUTE FUNCTION public.notify_change('environments');

DROP TRIGGER IF EXISTS project_environments_notify_change_insdel ON public.project_environments;
CREATE TRIGGER project_environments_notify_change_insdel
  AFTER INSERT OR DELETE ON public.project_environments
  FOR EACH ROW EXECUTE FUNCTION public.notify_change('environments');

DROP TRIGGER IF EXISTS project_fabrics_notify_change_upd ON public.project_fabrics;
CREATE TRIGGER project_fabrics_notify_change_upd
  AFTER UPDATE ON public.project_fabrics
  FOR EACH ROW WHEN ((OLD.status, OLD.status_message) IS DISTINCT FROM (NEW.status, NEW.status_message))
  EXECUTE FUNCTION public.notify_change('environments');

-- The component family has org_id (derive_component_org_id) and project_id but no user_id, so it
-- gets its own thin notifier. TG_ARGV[0] is the topic.
CREATE OR REPLACE FUNCTION public.notify_component_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change(TG_ARGV[0], OLD.id, OLD.org_id, NULL, OLD.project_id);
  ELSE
    PERFORM public.emit_change(TG_ARGV[0], NEW.id, NEW.org_id, NULL, NEW.project_id);
  END IF;
  RETURN NULL;
END;
$$;

-- Every family table notifies `environments`, except:
--   · project_addons — its own topic, below;
--   · the four tables the board never renders: project_changes (the staging rows a CLI or a save
--     writes K at a time — K hints, each refetching the heaviest read, for rows nobody draws),
--     project_git_credentials, project_source_repos and project_repositories.
-- The family is read from project_component_tables(), never restated, so a new component table is
-- covered the day it joins the family. The UPDATE trigger's column list is DERIVED per table: the
-- lifecycle and health columns the board renders, intersected with the columns that table actually
-- has. A table with none of them gets the INSERT/DELETE trigger only. An excluded table has any
-- trigger an earlier version of this block created DROPPED, so the exclusion holds on a database
-- that already ran it.
DO $$
DECLARE
  tbl TEXT;
  cols TEXT[];
BEGIN
  FOREACH tbl IN ARRAY public.project_component_tables() LOOP
    IF tbl IN ('project_addons', 'project_changes', 'project_git_credentials',
               'project_source_repos', 'project_repositories') THEN
      IF tbl <> 'project_addons' THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %1$s_notify_change_upd ON public.%1$I', tbl);
        EXECUTE format('DROP TRIGGER IF EXISTS %1$s_notify_change_insdel ON public.%1$I', tbl);
      END IF;
      CONTINUE;
    END IF;
    SELECT array_agg(c.column_name::text ORDER BY c.column_name)
      INTO cols
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = tbl
       AND c.column_name IN ('status', 'status_message', 'health', 'sync_status', 'scan_status',
                             'commit_sha', 'deployed_commit_sha', 'enabled', 'rendered');
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_notify_change_upd ON public.%1$I', tbl);
    IF cols IS NOT NULL THEN
      EXECUTE format(
        'CREATE TRIGGER %1$s_notify_change_upd AFTER UPDATE ON public.%1$I FOR EACH ROW
           WHEN ((%2$s) IS DISTINCT FROM (%3$s))
           EXECUTE FUNCTION public.notify_component_change(''environments'')',
        tbl,
        (SELECT string_agg('OLD.' || quote_ident(x), ', ') FROM unnest(cols) x),
        (SELECT string_agg('NEW.' || quote_ident(x), ', ') FROM unnest(cols) x));
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS %1$s_notify_change_insdel ON public.%1$I', tbl);
    EXECUTE format(
      'CREATE TRIGGER %1$s_notify_change_insdel AFTER INSERT OR DELETE ON public.%1$I
         FOR EACH ROW EXECUTE FUNCTION public.notify_component_change(''environments'')', tbl);
  END LOOP;
END $$;

-- project_addons: catalog add-ons AND BYO charts (source = 'byo'). Not listed: last_synced_at and
-- scanned_at (stamped on every reconcile/scan, with or without a change), created_at, updated_at.
DROP TRIGGER IF EXISTS project_addons_notify_change_upd ON public.project_addons;
CREATE TRIGGER project_addons_notify_change_upd
  AFTER UPDATE ON public.project_addons
  FOR EACH ROW WHEN (
    (OLD.status, OLD.status_message, OLD.health, OLD.sync_status, OLD.enabled, OLD.version,
     OLD.mode, OLD.scan_status, OLD."values", OLD.values_yaml, OLD.namespace)
    IS DISTINCT FROM
    (NEW.status, NEW.status_message, NEW.health, NEW.sync_status, NEW.enabled, NEW.version,
     NEW.mode, NEW.scan_status, NEW."values", NEW.values_yaml, NEW.namespace)
  )
  EXECUTE FUNCTION public.notify_component_change('addons');

DROP TRIGGER IF EXISTS project_addons_notify_change_insdel ON public.project_addons;
CREATE TRIGGER project_addons_notify_change_insdel
  AFTER INSERT OR DELETE ON public.project_addons
  FOR EACH ROW EXECUTE FUNCTION public.notify_component_change('addons');

-- ── The general-settings topics (#6128): `organization` and `projects`. ────────────────────────
-- Reuses emit_change() from the real-time block near the top. Same contract as the jobs triggers:
-- identifiers only, and an UPDATE fires only when a column the console renders CHANGED.
--
-- ROUTING (lib/realtime/routing.ts):
--   · organization → the org arm `o:<org id>`, unfiltered. Every member reads the org's name, slug,
--     logo and General settings (the switcher, the breadcrumb, Settings → General).
--   · projects → the org arm `o:<org_id>`, filtered through the PDP's `view` on the project itself.
--     Both arms of the projects RLS policy are on `org_id` (`org_id = current_org OR org_id =
--     current_owner`, the owner_all loop above), and a personal-scope stream's org IS its user, so
--     the org arm reaches the personal scope too; `user_id` (the creator) is not an RLS arm.

-- The organization row: what the console renders of it. Not listed: createdAt, updatedAt. No
-- INSERT/DELETE trigger: a new org has no stream open on it yet, and a deleted org's streams are
-- revoked (the membership is gone), so neither has anyone to tell.
CREATE OR REPLACE FUNCTION public.notify_organization_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.emit_change('organization', NEW.id, NEW.id, NULL, NULL);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS organization_notify_change_upd ON public.organization;
CREATE TRIGGER organization_notify_change_upd
  AFTER UPDATE ON public.organization
  FOR EACH ROW WHEN (
    (OLD.name, OLD.slug, OLD.logo, OLD.metadata)
    IS DISTINCT FROM
    (NEW.name, NEW.slug, NEW.logo, NEW.metadata)
  )
  EXECUTE FUNCTION public.notify_organization_change();

-- A project row: the switcher, breadcrumbs, palette, project list and Settings → General render its
-- name and slug; the project list its region, cloud account and cost estimate. `p` is the project's
-- own id, so the PDP filter asks about the row itself. Not listed: iac_version,
-- webhook_ca_consumers, created_at, updated_at, and org_id/user_id (backfill-only writes).
CREATE OR REPLACE FUNCTION public.notify_project_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('projects', OLD.id, OLD.org_id, OLD.user_id, OLD.id);
  ELSE
    PERFORM public.emit_change('projects', NEW.id, NEW.org_id, NEW.user_id, NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS projects_notify_change_upd ON public.projects;
CREATE TRIGGER projects_notify_change_upd
  AFTER UPDATE ON public.projects
  FOR EACH ROW WHEN (
    (OLD.project_name, OLD.slug, OLD.region, OLD.cloud_identity_id, OLD.estimated_monthly_cost)
    IS DISTINCT FROM
    (NEW.project_name, NEW.slug, NEW.region, NEW.cloud_identity_id, NEW.estimated_monthly_cost)
  )
  EXECUTE FUNCTION public.notify_project_change();

DROP TRIGGER IF EXISTS projects_notify_change_insdel ON public.projects;
CREATE TRIGGER projects_notify_change_insdel
  AFTER INSERT OR DELETE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.notify_project_change();

-- ── The Environments page's promotion topics (#6120): on `environments`. ───────────────────────────
-- What the page shows that changes without the viewer acting: a promotion advancing (its PLAN or
-- DEPLOY job ends, a teammate approves or rejects it, the gate evaluation is rewritten), an approval
-- slot being decided, and a teammate editing an environment's protection rules. Same contract as
-- the board's triggers above: identifiers only, an UPDATE fires only when a column the page renders
-- CHANGED, routed on the ORG arm and filtered through the PDP's `view` on the row's project
-- (lib/realtime/routing.ts, `environments`).
--
-- One notifier for the three tables. Each carries id, project_id and a NULLABLE org_id (no trigger
-- stamps it on these tables, and the service-role lifecycle writes approval slots without one), so
-- the org falls back to the PROJECT's — the source of truth the reads bind to
-- (lib/promotions/org-binding.ts). `u` is NULL: none of these rows' user columns is an RLS arm.
-- DEFINER RIGHTS for that one lookup, for the reason derive_component_org_id gives: the writer may be
-- the app role, and an RLS policy hiding the project would route the notice nowhere. It reads one
-- column of the project the row's own FK names and returns nothing to the caller.
CREATE OR REPLACE FUNCTION public.notify_promotion_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE
  v_id uuid;
  v_project uuid;
  v_org uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_id := OLD.id; v_project := OLD.project_id; v_org := OLD.org_id;
  ELSE
    v_id := NEW.id; v_project := NEW.project_id; v_org := NEW.org_id;
  END IF;
  IF v_org IS NULL THEN
    SELECT p.org_id INTO v_org FROM public.projects p WHERE p.id = v_project;
  END IF;
  PERFORM public.emit_change('environments', v_id, v_org, NULL, v_project);
  RETURN NULL;
END;
$$;

-- environment_promotions. Not listed: candidate_hash (written once, with the row), updated_at and
-- completed_at (they move with status), user_id, org_id.
DROP TRIGGER IF EXISTS environment_promotions_notify_change_upd ON public.environment_promotions;
CREATE TRIGGER environment_promotions_notify_change_upd
  AFTER UPDATE ON public.environment_promotions
  FOR EACH ROW WHEN (
    (OLD.status, OLD.error_message, OLD.gate_evaluations, OLD.diff_summary, OLD.plan_job_id,
     OLD.deploy_job_id)
    IS DISTINCT FROM
    (NEW.status, NEW.error_message, NEW.gate_evaluations, NEW.diff_summary, NEW.plan_job_id,
     NEW.deploy_job_id)
  )
  EXECUTE FUNCTION public.notify_promotion_change();

DROP TRIGGER IF EXISTS environment_promotions_notify_change_insdel ON public.environment_promotions;
CREATE TRIGGER environment_promotions_notify_change_insdel
  AFTER INSERT OR DELETE ON public.environment_promotions
  FOR EACH ROW EXECUTE FUNCTION public.notify_promotion_change();

-- promotion_approvals: a slot opened (insert) or decided. Not listed: created_at, decided_at (it moves
-- with status), required_role (written once).
DROP TRIGGER IF EXISTS promotion_approvals_notify_change_upd ON public.promotion_approvals;
CREATE TRIGGER promotion_approvals_notify_change_upd
  AFTER UPDATE ON public.promotion_approvals
  FOR EACH ROW WHEN (
    (OLD.status, OLD.decided_by, OLD.comment) IS DISTINCT FROM (NEW.status, NEW.decided_by, NEW.comment)
  )
  EXECUTE FUNCTION public.notify_promotion_change();

DROP TRIGGER IF EXISTS promotion_approvals_notify_change_insdel ON public.promotion_approvals;
CREATE TRIGGER promotion_approvals_notify_change_insdel
  AFTER INSERT OR DELETE ON public.promotion_approvals
  FOR EACH ROW EXECUTE FUNCTION public.notify_promotion_change();

-- apply_approvals (AGT-L5, #6862): an agent's deploy/destroy approval request was recorded, decided,
-- used, or replaced by a newer plan. The in-conversation approval card reads it through a query the
-- `environments` topic invalidates (IN_APP_APPROVAL_KEY, lib/query/topics.ts), so a teammate's
-- decision reaches the requester's card without a poll. The row carries id, project_id and a NOT NULL
-- org_id, so the promotion notifier serves it as written. Not listed: decided_at and consumed_at (they
-- move with status), approver_session_id (moves with approver_user_id), and the request's own columns,
-- written once. `expired` is computed at read time (lib/approvals/read.ts), not written, so no
-- trigger can announce it; the card re-reads once at `expires_at` itself.
DROP TRIGGER IF EXISTS apply_approvals_notify_change_upd ON public.apply_approvals;
CREATE TRIGGER apply_approvals_notify_change_upd
  AFTER UPDATE ON public.apply_approvals
  FOR EACH ROW WHEN (
    (OLD.status, OLD.approver_user_id, OLD.consumed_job_id)
    IS DISTINCT FROM
    (NEW.status, NEW.approver_user_id, NEW.consumed_job_id)
  )
  EXECUTE FUNCTION public.notify_promotion_change();

DROP TRIGGER IF EXISTS apply_approvals_notify_change_insdel ON public.apply_approvals;
CREATE TRIGGER apply_approvals_notify_change_insdel
  AFTER INSERT OR DELETE ON public.apply_approvals
  FOR EACH ROW EXECUTE FUNCTION public.notify_promotion_change();

-- environment_protection_rules: the gates the env card summarises and the rules drawer edits. Not
-- listed: updated_at (stamped on every save, change or not), user_id, org_id.
DROP TRIGGER IF EXISTS environment_protection_rules_notify_change_upd ON public.environment_protection_rules;
CREATE TRIGGER environment_protection_rules_notify_change_upd
  AFTER UPDATE ON public.environment_protection_rules
  FOR EACH ROW WHEN (
    (OLD.require_predecessor, OLD.require_verify_pass, OLD.require_approval, OLD.approvers,
     OLD.soak_minutes, OLD.cost_delta_threshold)
    IS DISTINCT FROM
    (NEW.require_predecessor, NEW.require_verify_pass, NEW.require_approval, NEW.approvers,
     NEW.soak_minutes, NEW.cost_delta_threshold)
  )
  EXECUTE FUNCTION public.notify_promotion_change();

DROP TRIGGER IF EXISTS environment_protection_rules_notify_change_insdel ON public.environment_protection_rules;
CREATE TRIGGER environment_protection_rules_notify_change_insdel
  AFTER INSERT OR DELETE ON public.environment_protection_rules
  FOR EACH ROW EXECUTE FUNCTION public.notify_promotion_change();

-- ── The Evidence surface's posture rows (#6126): environment_drift and environment_security. ─────
-- Same contract as the board's triggers above — identifiers only, and an UPDATE fires only when a
-- column the UI renders CHANGED. Both notify `environments`: the Evidence read and the board's
-- environment status show an environment's drift and security posture. The hint's id is the
-- ENVIRONMENT's, so it names what changed in the reader's terms.
--
-- Why these need their own trigger when the scan is a job: the job-status route writes the posture
-- AFTER `update_job_status` has committed the job's terminal status, so the `jobs` hint arrives first
-- and the refetch it causes can read the previous posture. This hint is what carries the result.
--
-- ROUTING: these rows are RLS-less project children with no org_id, so the notifier reads the org
-- from the parent project; lib/realtime/routing.ts routes `environments` on the org arm, filtered
-- through the PDP's `view` on the row's project. When the parent project is already gone (a cascade
-- delete), the org reads NULL and the notice routes nowhere — the project's own delete is the hint.
--
-- Listed: everything the Evidence table and drawer render, scanned_at included (the Checked column).
-- A posture write is the tail of a scan JOB, so its rate is the job rate, not a heartbeat's.
CREATE OR REPLACE FUNCTION public.notify_posture_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    r := OLD;
  ELSE
    r := NEW;
  END IF;
  PERFORM public.emit_change('environments', r.environment_id,
    (SELECT p.org_id FROM public.projects p WHERE p.id = r.project_id), NULL, r.project_id);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS environment_drift_notify_change_upd ON public.environment_drift;
CREATE TRIGGER environment_drift_notify_change_upd
  AFTER UPDATE ON public.environment_drift
  FOR EACH ROW WHEN (
    (OLD.in_sync, OLD.drifted, OLD.details, OLD.scanned_at)
    IS DISTINCT FROM
    (NEW.in_sync, NEW.drifted, NEW.details, NEW.scanned_at)
  )
  EXECUTE FUNCTION public.notify_posture_change();

DROP TRIGGER IF EXISTS environment_drift_notify_change_insdel ON public.environment_drift;
CREATE TRIGGER environment_drift_notify_change_insdel
  AFTER INSERT OR DELETE ON public.environment_drift
  FOR EACH ROW EXECUTE FUNCTION public.notify_posture_change();

DROP TRIGGER IF EXISTS environment_security_notify_change_upd ON public.environment_security;
CREATE TRIGGER environment_security_notify_change_upd
  AFTER UPDATE ON public.environment_security
  FOR EACH ROW WHEN (
    (OLD.critical, OLD.high, OLD.medium, OLD.low, OLD.report_count, OLD.scanned, OLD.scanned_at)
    IS DISTINCT FROM
    (NEW.critical, NEW.high, NEW.medium, NEW.low, NEW.report_count, NEW.scanned, NEW.scanned_at)
  )
  EXECUTE FUNCTION public.notify_posture_change();

DROP TRIGGER IF EXISTS environment_security_notify_change_insdel ON public.environment_security;
CREATE TRIGGER environment_security_notify_change_insdel
  AFTER INSERT OR DELETE ON public.environment_security
  FOR EACH ROW EXECUTE FUNCTION public.notify_posture_change();

-- ── The people & access topics (#6129): `members` and `access`. ─────────────────────────────────
-- Reuses emit_change() from the real-time block near the top. Same contract as the jobs triggers:
-- identifiers only, and an UPDATE fires only when a column the console renders CHANGED.
--
-- ROUTING (lib/realtime/routing.ts):
--   · members → the org arm `o:<org>`, unfiltered. Every member of an org reads its member list,
--     its pending invitations and its teams (the members.* reads answer any member).
--   · access  → the org's `oaccess:<org>` key, held only by a stream whose actor may `view` members:
--     grants and custom roles are read under `member:view`, which an operator does not hold.
-- `u`/`p` are not RLS arms of any of these tables and are sent NULL.

-- member: the role and the lifecycle status are what the table shows (and what a suspension or a
-- role change writes). Not listed: created_at, and organization_id/user_id (never rewritten).
-- NOT HINTED: a member's name, email or avatar — those are `user` columns, and `user` has no
-- trigger; the members table shows the new values on its next read (focus, navigation, any
-- other members hint), not live.
CREATE OR REPLACE FUNCTION public.notify_member_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('members', OLD.id, OLD.organization_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('members', NEW.id, NEW.organization_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS member_notify_change_upd ON public.member;
CREATE TRIGGER member_notify_change_upd
  AFTER UPDATE ON public.member
  FOR EACH ROW WHEN ((OLD.role, OLD.status) IS DISTINCT FROM (NEW.role, NEW.status))
  EXECUTE FUNCTION public.notify_member_change();

DROP TRIGGER IF EXISTS member_notify_change_insdel ON public.member;
CREATE TRIGGER member_notify_change_insdel
  AFTER INSERT OR DELETE ON public.member
  FOR EACH ROW EXECUTE FUNCTION public.notify_member_change();

-- invitation: a pending invitation is a row of the members table; accepting, cancelling or
-- re-roling it changes status/role. Not listed: expires_at, team_id, inviter_id, created_at.
DROP TRIGGER IF EXISTS invitation_notify_change_upd ON public.invitation;
CREATE TRIGGER invitation_notify_change_upd
  AFTER UPDATE ON public.invitation
  FOR EACH ROW WHEN (
    (OLD.status, OLD.role, OLD.email) IS DISTINCT FROM (NEW.status, NEW.role, NEW.email)
  )
  EXECUTE FUNCTION public.notify_member_change();

DROP TRIGGER IF EXISTS invitation_notify_change_insdel ON public.invitation;
CREATE TRIGGER invitation_notify_change_insdel
  AFTER INSERT OR DELETE ON public.invitation
  FOR EACH ROW EXECUTE FUNCTION public.notify_member_change();

-- team: its name. Not listed: member_count (a counter better-auth keeps; the membership itself is
-- team_member's hint below), created_at, updated_at.
DROP TRIGGER IF EXISTS team_notify_change_upd ON public.team;
CREATE TRIGGER team_notify_change_upd
  AFTER UPDATE ON public.team
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name)
  EXECUTE FUNCTION public.notify_member_change();

DROP TRIGGER IF EXISTS team_notify_change_insdel ON public.team;
CREATE TRIGGER team_notify_change_insdel
  AFTER INSERT OR DELETE ON public.team
  FOR EACH ROW EXECUTE FUNCTION public.notify_member_change();

-- team_member carries no org, so its team's is looked up; the hint names the TEAM (the row the
-- teams page shows). A team_member deleted by its team's cascade finds no team and routes nowhere —
-- the team's own delete above carries that hint.
CREATE OR REPLACE FUNCTION public.notify_team_member_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_team uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.team_id ELSE NEW.team_id END;
BEGIN
  PERFORM public.emit_change('members', v_team,
    (SELECT t.organization_id FROM public.team t WHERE t.id = v_team), NULL, NULL);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS team_member_notify_change_insdel ON public.team_member;
CREATE TRIGGER team_member_notify_change_insdel
  AFTER INSERT OR DELETE ON public.team_member
  FOR EACH ROW EXECUTE FUNCTION public.notify_team_member_change();

-- grants: every column the Access table renders. Not listed: created_at.
CREATE OR REPLACE FUNCTION public.notify_grant_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('access', OLD.id, OLD.org_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('access', NEW.id, NEW.org_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS grants_notify_change_upd ON public.grants;
CREATE TRIGGER grants_notify_change_upd
  AFTER UPDATE ON public.grants
  FOR EACH ROW WHEN (
    (OLD.principal_type, OLD.principal_id, OLD.effect, OLD.role_id, OLD.permission_key,
     OLD.resource_type, OLD.resource_id)
    IS DISTINCT FROM
    (NEW.principal_type, NEW.principal_id, NEW.effect, NEW.role_id, NEW.permission_key,
     NEW.resource_type, NEW.resource_id)
  )
  EXECUTE FUNCTION public.notify_grant_change();

DROP TRIGGER IF EXISTS grants_notify_change_insdel ON public.grants;
CREATE TRIGGER grants_notify_change_insdel
  AFTER INSERT OR DELETE ON public.grants
  FOR EACH ROW EXECUTE FUNCTION public.notify_grant_change();

-- ── Durable tuple repair (authz_tuple_repair; lib/authz/tuple-repair.ts) ─────────────────────────────
-- Where OpenFGA decides, a grant's tuples ARE its access, so a committed write that leaves them wrong
-- must be repaired even when the process that made it stops before its own tuple write. These
-- triggers record the repair IN THE SAME TRANSACTION as the write, whichever code path made it:
--   · a deleted grant: `remove`, with the keys its tuples expanded to (its key, or its role's keys);
--   · permissions taken out of a role: `remove` for each grant using the role, with the removed keys;
--   · a deleted role: `remove` for each grant using it, with the role's keys, read BEFORE the delete,
--     because the cascade may take `role_permission` first;
--   · a new deny, or a permission added to a role a deny uses: `sync` (a deny stored but not in the
--     store excludes nothing);
--   · a person put on or taken off a team: `team_member`;
--   · a resource hierarchy edge added or removed: `edge`.
-- A new ALLOW grant is not queued: one missing from the store fails closed.
-- `narrows` marks a row whose change takes access away (an allow removed, a deny written, a person off
-- a team or onto one that carries a deny, an edge removed or placed under a parent that carries one);
-- the worker claims those first, so a backlog of additions cannot delay one. Every value is filtered to what
-- the table's checks accept, so a repair row can never abort the write it records.
-- SERVICE-ROLE ONLY: RLS on with no app policy, and the app role keeps no grant on it. The trigger
-- functions are SECURITY DEFINER for that reason: a write made on the app role must still record its
-- repair, and must never fail because it cannot.
ALTER TABLE public.authz_tuple_repair ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_app') THEN
    EXECUTE 'REVOKE ALL ON public.authz_tuple_repair FROM alethia_app';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_grant_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  INSERT INTO public.authz_tuple_repair
    (kind, org_id, principal_type, principal_id, effect, role_id, permission_key, permission_keys,
     resource_type, resource_id, narrows)
  SELECT 'remove', g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, g.permission_key,
         CASE WHEN g.permission_key IS NOT NULL THEN ARRAY[g.permission_key]
              ELSE coalesce((SELECT array_agg(rp.permission_key) FROM public.role_permission rp
                             WHERE rp.role_id = g.role_id), '{}'::text[]) END,
         g.resource_type, g.resource_id, g.effect = 'allow'
  FROM gone g
  WHERE g.principal_type IN ('user', 'team') AND g.effect IN ('allow', 'deny');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS grants_tuple_repair_delete ON public.grants;
CREATE TRIGGER grants_tuple_repair_delete
  AFTER DELETE ON public.grants
  REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_grant_delete();

CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_deny_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  INSERT INTO public.authz_tuple_repair
    (kind, org_id, principal_type, principal_id, effect, role_id, permission_key, resource_type, resource_id,
     narrows)
  SELECT 'sync', g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, g.permission_key,
         g.resource_type, g.resource_id, true
  FROM added g
  WHERE g.effect = 'deny' AND g.principal_type IN ('user', 'team');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS grants_tuple_repair_deny_insert ON public.grants;
CREATE TRIGGER grants_tuple_repair_deny_insert
  AFTER INSERT ON public.grants
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_deny_insert();

CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_role_permission_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  INSERT INTO public.authz_tuple_repair
    (kind, org_id, principal_type, principal_id, effect, role_id, permission_key, permission_keys,
     resource_type, resource_id, narrows)
  SELECT 'remove', g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, NULL, k.keys,
         g.resource_type, g.resource_id, g.effect = 'allow'
  FROM (SELECT role_id, array_agg(permission_key) AS keys FROM gone GROUP BY role_id) k
  JOIN public.grants g ON g.role_id = k.role_id
  WHERE g.principal_type IN ('user', 'team') AND g.effect IN ('allow', 'deny');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS role_permission_tuple_repair_delete ON public.role_permission;
CREATE TRIGGER role_permission_tuple_repair_delete
  AFTER DELETE ON public.role_permission
  REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_role_permission_delete();

CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_role_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  INSERT INTO public.authz_tuple_repair
    (kind, org_id, principal_type, principal_id, effect, role_id, permission_key, permission_keys,
     resource_type, resource_id, narrows)
  SELECT 'remove', g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, NULL,
         coalesce((SELECT array_agg(rp.permission_key) FROM public.role_permission rp
                   WHERE rp.role_id = OLD.id), '{}'::text[]),
         g.resource_type, g.resource_id, g.effect = 'allow'
  FROM public.grants g
  WHERE g.role_id = OLD.id AND g.principal_type IN ('user', 'team') AND g.effect IN ('allow', 'deny');
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS role_tuple_repair_delete ON public.role;
CREATE TRIGGER role_tuple_repair_delete
  BEFORE DELETE ON public.role
  FOR EACH ROW EXECUTE FUNCTION public.authz_tuple_repair_on_role_delete();

-- A permission ADDED to a role: `sync` for each DENY grant using the role (a deny whose new key is not
-- in the store excludes nothing). An allow's missing key fails closed, so allows are not queued.
CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_role_permission_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  INSERT INTO public.authz_tuple_repair
    (kind, org_id, principal_type, principal_id, effect, role_id, permission_key, resource_type, resource_id,
     narrows)
  SELECT 'sync', g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, NULL,
         g.resource_type, g.resource_id, true
  FROM (SELECT DISTINCT role_id FROM added) k
  JOIN public.grants g ON g.role_id = k.role_id
  WHERE g.effect = 'deny' AND g.principal_type IN ('user', 'team');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS role_permission_tuple_repair_insert ON public.role_permission;
CREATE TRIGGER role_permission_tuple_repair_insert
  AFTER INSERT ON public.role_permission
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_role_permission_insert();

-- A person put on or taken off a team: `team_member`. A stale membership tuple keeps the team's allows
-- reaching someone who left (fail-open), and a missing one keeps its denies from reaching someone who
-- joined. The worker writes or deletes the tuple by whether the row exists when it runs. The team's org
-- is read when the team still exists (a team delete's cascade has already removed it).
CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_team_member_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.authz_tuple_repair (kind, org_id, principal_id, resource_type, resource_id, narrows)
    -- Joining a team that carries a deny takes access away too.
    SELECT 'team_member', t.organization_id, m.user_id, 'team', m.team_id,
           EXISTS (SELECT 1 FROM public.grants g
                   WHERE g.org_id = t.organization_id AND g.principal_id = m.team_id
                     AND g.principal_type = 'team' AND g.effect = 'deny')
    FROM added m LEFT JOIN public.team t ON t.id = m.team_id;
  ELSE
    INSERT INTO public.authz_tuple_repair (kind, org_id, principal_id, resource_type, resource_id, narrows)
    SELECT 'team_member', t.organization_id, m.user_id, 'team', m.team_id, true
    FROM gone m LEFT JOIN public.team t ON t.id = m.team_id;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS team_member_tuple_repair_insert ON public.team_member;
CREATE TRIGGER team_member_tuple_repair_insert
  AFTER INSERT ON public.team_member
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_team_member_change();
DROP TRIGGER IF EXISTS team_member_tuple_repair_delete ON public.team_member;
CREATE TRIGGER team_member_tuple_repair_delete
  AFTER DELETE ON public.team_member
  REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_team_member_change();

-- A resource hierarchy edge added or removed: `edge`. A stale `parent` tuple keeps access inherited
-- through the old parent, and a missing one keeps a deny on the parent from reaching the child. The
-- worker writes or deletes the tuple by whether the edge exists when it runs.
CREATE OR REPLACE FUNCTION public.authz_tuple_repair_on_hierarchy_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.authz_tuple_repair (kind, resource_type, resource_id, parent_type, parent_id, narrows)
    -- Placing a resource under a parent that carries a deny takes access away too (the parent's own
    -- denies; ones further up reach the child through the parent's existing edges).
    SELECT 'edge', e.child_type, e.child_id, e.parent_type, e.parent_id,
           EXISTS (SELECT 1 FROM public.grants g
                   WHERE g.resource_type = e.parent_type AND g.resource_id = e.parent_id AND g.effect = 'deny')
    FROM added e;
  ELSE
    INSERT INTO public.authz_tuple_repair (kind, resource_type, resource_id, parent_type, parent_id, narrows)
    SELECT 'edge', e.child_type, e.child_id, e.parent_type, e.parent_id, true FROM gone e;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS resource_hierarchy_tuple_repair_insert ON public.resource_hierarchy;
CREATE TRIGGER resource_hierarchy_tuple_repair_insert
  AFTER INSERT ON public.resource_hierarchy
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_hierarchy_change();
DROP TRIGGER IF EXISTS resource_hierarchy_tuple_repair_delete ON public.resource_hierarchy;
CREATE TRIGGER resource_hierarchy_tuple_repair_delete
  AFTER DELETE ON public.resource_hierarchy
  REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION public.authz_tuple_repair_on_hierarchy_change();

-- role: a custom role's name and description (a built-in role has no org and routes nowhere).
CREATE OR REPLACE FUNCTION public.notify_role_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('access', OLD.id, OLD.organization_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('access', NEW.id, NEW.organization_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS role_notify_change_upd ON public.role;
CREATE TRIGGER role_notify_change_upd
  AFTER UPDATE ON public.role
  FOR EACH ROW WHEN ((OLD.name, OLD.description) IS DISTINCT FROM (NEW.name, NEW.description))
  EXECUTE FUNCTION public.notify_role_change();

DROP TRIGGER IF EXISTS role_notify_change_insdel ON public.role;
CREATE TRIGGER role_notify_change_insdel
  AFTER INSERT OR DELETE ON public.role
  FOR EACH ROW EXECUTE FUNCTION public.notify_role_change();

-- role_permission carries no org and no id of its own: the hint names the ROLE, with the role's
-- org looked up (a cascade from the role's delete finds none; the role's own delete carries it).
-- Rewriting a role's key set deletes and re-inserts its rows; identical notices inside one
-- transaction are delivered once (NOTIFY de-duplicates them), and the client coalesces the rest.
CREATE OR REPLACE FUNCTION public.notify_role_permission_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_role uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.role_id ELSE NEW.role_id END;
BEGIN
  PERFORM public.emit_change('access', v_role,
    (SELECT r.organization_id FROM public.role r WHERE r.id = v_role), NULL, NULL);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS role_permission_notify_change_insdel ON public.role_permission;
CREATE TRIGGER role_permission_notify_change_insdel
  AFTER INSERT OR DELETE ON public.role_permission
  FOR EACH ROW EXECUTE FUNCTION public.notify_role_permission_change();

-- sso_provider (#6129): the SSO page's list — a provider registered, edited, verified or removed.
-- Read under `member:view` (lib/rpc/procedures/sso.ts), so it rides the `access` topic and reaches
-- only `oaccess:<org>` holders. The columns the page shows: its id, domain and issuer, its configs
-- (protocol, client id, sign-on URL, certificate fingerprint) and its verification state. An
-- instance-wide provider (organization_id NULL) has no org and routes nowhere.
CREATE OR REPLACE FUNCTION public.notify_sso_provider_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('access', OLD.id, OLD.organization_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('access', NEW.id, NEW.organization_id, NULL, NULL);
    -- A provider moved to another org (no path does this today) is gone from the old org's list.
    IF TG_OP = 'UPDATE' AND OLD.organization_id IS DISTINCT FROM NEW.organization_id THEN
      PERFORM public.emit_change('access', OLD.id, OLD.organization_id, NULL, NULL);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS sso_provider_notify_change_upd ON public.sso_provider;
CREATE TRIGGER sso_provider_notify_change_upd
  AFTER UPDATE ON public.sso_provider
  FOR EACH ROW WHEN (
    (OLD.provider_id, OLD.domain, OLD.issuer, OLD.oidc_config, OLD.saml_config, OLD.domain_verified,
     OLD.organization_id)
    IS DISTINCT FROM
    (NEW.provider_id, NEW.domain, NEW.issuer, NEW.oidc_config, NEW.saml_config, NEW.domain_verified,
     NEW.organization_id)
  )
  EXECUTE FUNCTION public.notify_sso_provider_change();

DROP TRIGGER IF EXISTS sso_provider_notify_change_insdel ON public.sso_provider;
CREATE TRIGGER sso_provider_notify_change_insdel
  AFTER INSERT OR DELETE ON public.sso_provider
  FOR EACH ROW EXECUTE FUNCTION public.notify_sso_provider_change();

-- ── The editions wave's identity tables (EDN-S3, #6891; spec editions-identity-schema.md §8). ──
-- The enterprise settings pages (sign-in policy, group mapping, SCIM, audit streams) are read under
-- `member:view`, like the SSO page above, so every hint rides the `access` topic and reaches only
-- `oaccess:<org>` holders. One notifier for all of them; the row is read through to_jsonb, so a
-- column that one table lacks is never resolved on another.
--
-- The org: `org_id` on our own tables. The SCIM plugin's tables carry the plugin's
-- `provisioning_domain_id` (text) instead, which E7 sets to the org id; it is cast only when it is a
-- uuid, so a value of any other shape routes nowhere rather than failing the plugin's write. Three
-- SCIM tables name their connection or group instead, whose domain is looked up (a row removed by
-- its parent's cascade finds none; the parent's own delete carries the hint).
--
-- Not hinted: `user_second_factor`, `passkey` and `scim_subject` carry no org, and the `access`
-- topic routes by org only; the `session` columns belong to Better Auth's own table.
CREATE OR REPLACE FUNCTION public.scim_domain_org(p_domain text) RETURNS uuid
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_domain ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN p_domain::uuid END;
$$;

CREATE OR REPLACE FUNCTION public.notify_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  v_id uuid;
  v_org uuid;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'org_sign_in_policy' THEN
      v_id := (v_row->>'org_id')::uuid;
      v_org := v_id;
    WHEN 'idp_claim_group_member' THEN
      v_id := (v_row->>'group_id')::uuid;
      v_org := (v_row->>'org_id')::uuid;
    WHEN 'idp_managed_member_role' THEN
      v_id := (v_row->>'user_id')::uuid;
      v_org := (v_row->>'org_id')::uuid;
    WHEN 'idp_claim_value_seen' THEN
      v_id := (v_row->>'sso_provider_id')::uuid;
      v_org := (v_row->>'org_id')::uuid;
    WHEN 'idp_claim_group', 'idp_group_mapping', 'audit_stream_destination' THEN
      v_id := (v_row->>'id')::uuid;
      v_org := (v_row->>'org_id')::uuid;
    WHEN 'scim_managed_credential', 'scim_managed_connection_event' THEN
      v_id := (v_row->>'id')::uuid;
      v_org := public.scim_domain_org((SELECT c.provisioning_domain_id FROM public.scim_managed_connection c
                                        WHERE c.id = (v_row->>'connection_record_id')::uuid));
    WHEN 'scim_group_member' THEN
      v_id := (v_row->>'group_id')::uuid;
      v_org := public.scim_domain_org((SELECT g.provisioning_domain_id FROM public.scim_group g
                                        WHERE g.id = (v_row->>'group_id')::uuid));
    ELSE
      -- scim_managed_connection, scim_connection_binding, scim_identity_tombstone, scim_user,
      -- scim_projection_grant, scim_group.
      v_id := (v_row->>'id')::uuid;
      v_org := public.scim_domain_org(v_row->>'provisioning_domain_id');
  END CASE;
  IF v_org IS NOT NULL THEN
    PERFORM public.emit_change('access', v_id, v_org, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- INSERT and DELETE on every hinted table.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'org_sign_in_policy', 'idp_claim_group', 'idp_claim_group_member', 'idp_claim_value_seen', 'idp_group_mapping',
    'idp_managed_member_role', 'audit_stream_destination', 'scim_managed_connection',
    'scim_managed_credential', 'scim_managed_connection_event', 'scim_connection_binding',
    'scim_identity_tombstone', 'scim_user', 'scim_projection_grant', 'scim_group', 'scim_group_member'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_notify_change_insdel', t);
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.notify_identity_change()',
      t || '_notify_change_insdel', t);
  END LOOP;
END $$;

-- UPDATE, only when a column a settings page shows changes. Deliberately NOT listed: the delivery
-- worker's bookkeeping (`cursor_*`, `last_attempt_at`, `last_success_at`, `next_attempt_at`,
-- `consecutive_failures`), a SCIM credential's `last_used_at` (written on every request), and every
-- `*_key`, `revision`, lease and `updated_at` column. idp_claim_group_member and the append-only
-- event and tombstone tables are only ever inserted or deleted.
DROP TRIGGER IF EXISTS org_sign_in_policy_notify_change_upd ON public.org_sign_in_policy;
CREATE TRIGGER org_sign_in_policy_notify_change_upd
  AFTER UPDATE ON public.org_sign_in_policy
  FOR EACH ROW WHEN (
    (OLD.sso_enforced, OLD.require_second_factor, OLD.second_factor_phishing_resistant_only,
     OLD.require_idp_mfa_claim, OLD.session_max_age_minutes, OLD.session_idle_minutes,
     OLD.jit_provisioning, OLD.group_source, OLD.group_claim)
    IS DISTINCT FROM
    (NEW.sso_enforced, NEW.require_second_factor, NEW.second_factor_phishing_resistant_only,
     NEW.require_idp_mfa_claim, NEW.session_max_age_minutes, NEW.session_idle_minutes,
     NEW.jit_provisioning, NEW.group_source, NEW.group_claim)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS idp_claim_group_notify_change_upd ON public.idp_claim_group;
CREATE TRIGGER idp_claim_group_notify_change_upd
  AFTER UPDATE ON public.idp_claim_group
  FOR EACH ROW WHEN ((OLD.claim_value, OLD.label) IS DISTINCT FROM (NEW.claim_value, NEW.label))
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS idp_group_mapping_notify_change_upd ON public.idp_group_mapping;
CREATE TRIGGER idp_group_mapping_notify_change_upd
  AFTER UPDATE ON public.idp_group_mapping
  FOR EACH ROW WHEN (
    (OLD.scim_group_id, OLD.claim_group_id, OLD.team_id, OLD.member_role)
    IS DISTINCT FROM (NEW.scim_group_id, NEW.claim_group_id, NEW.team_id, NEW.member_role)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS idp_managed_member_role_notify_change_upd ON public.idp_managed_member_role;
CREATE TRIGGER idp_managed_member_role_notify_change_upd
  AFTER UPDATE ON public.idp_managed_member_role
  FOR EACH ROW WHEN ((OLD.role_before, OLD.applied_role) IS DISTINCT FROM (NEW.role_before, NEW.applied_role))
  EXECUTE FUNCTION public.notify_identity_change();

-- The secret is never shown, but a page says when it was replaced, so a re-seal is hinted.
DROP TRIGGER IF EXISTS audit_stream_destination_notify_change_upd ON public.audit_stream_destination;
CREATE TRIGGER audit_stream_destination_notify_change_upd
  AFTER UPDATE ON public.audit_stream_destination
  FOR EACH ROW WHEN (
    (OLD.name, OLD.kind, OLD.config, OLD.secret, OLD.enabled, OLD.state, OLD.last_error)
    IS DISTINCT FROM (NEW.name, NEW.kind, NEW.config, NEW.secret, NEW.enabled, NEW.state, NEW.last_error)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS scim_managed_connection_notify_change_upd ON public.scim_managed_connection;
CREATE TRIGGER scim_managed_connection_notify_change_upd
  AFTER UPDATE ON public.scim_managed_connection
  FOR EACH ROW WHEN (
    (OLD.status, OLD.decommission_started_at, OLD.decommissioned_at)
    IS DISTINCT FROM (NEW.status, NEW.decommission_started_at, NEW.decommissioned_at)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS scim_managed_credential_notify_change_upd ON public.scim_managed_credential;
CREATE TRIGGER scim_managed_credential_notify_change_upd
  AFTER UPDATE ON public.scim_managed_credential
  FOR EACH ROW WHEN (
    (OLD.status, OLD.expires_at, OLD.revoked_at, OLD.decommissioned_at)
    IS DISTINCT FROM (NEW.status, NEW.expires_at, NEW.revoked_at, NEW.decommissioned_at)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS scim_connection_binding_notify_change_upd ON public.scim_connection_binding;
CREATE TRIGGER scim_connection_binding_notify_change_upd
  AFTER UPDATE ON public.scim_connection_binding
  FOR EACH ROW WHEN (
    (OLD.decommission_status, OLD.decommissioned_at, OLD.decommission_completed_at)
    IS DISTINCT FROM (NEW.decommission_status, NEW.decommissioned_at, NEW.decommission_completed_at)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS scim_user_notify_change_upd ON public.scim_user;
CREATE TRIGGER scim_user_notify_change_upd
  AFTER UPDATE ON public.scim_user
  FOR EACH ROW WHEN (
    (OLD.user_name, OLD.primary_email, OLD.display_name, OLD.active, OLD.external_id)
    IS DISTINCT FROM (NEW.user_name, NEW.primary_email, NEW.display_name, NEW.active, NEW.external_id)
  )
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS scim_projection_grant_notify_change_upd ON public.scim_projection_grant;
CREATE TRIGGER scim_projection_grant_notify_change_upd
  AFTER UPDATE ON public.scim_projection_grant
  FOR EACH ROW WHEN ((OLD.role, OLD.source_value) IS DISTINCT FROM (NEW.role, NEW.source_value))
  EXECUTE FUNCTION public.notify_identity_change();

DROP TRIGGER IF EXISTS scim_group_notify_change_upd ON public.scim_group;
CREATE TRIGGER scim_group_notify_change_upd
  AFTER UPDATE ON public.scim_group
  FOR EACH ROW WHEN ((OLD.display_name, OLD.external_id) IS DISTINCT FROM (NEW.display_name, NEW.external_id))
  EXECUTE FUNCTION public.notify_identity_change();

-- ── classification (#6129): dimensions, values and assignments. ──────────────────────────────
-- ROUTING (lib/realtime/routing.ts): the org arm `o:<org>`, unfiltered — the taxonomy is org-wide
-- and every member reads it (`classification.*` answer `org:view`). Every hint names a DIMENSION
-- (a value's or an assignment's parent), never the resource an assignment pins: the hint says the
-- taxonomy or its usage moved, which the settings page's counts already show every member, and a
-- chip on a project the viewer may not see is re-read through `classification.assignments`, which
-- still answers it with nothing. `u`/`p` are sent NULL. All three tables carry `org_id`.
CREATE OR REPLACE FUNCTION public.notify_classification_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- PL/pgSQL resolves a row field when the statement RUNS, so `dimension_id` is read only on the
  -- two child tables that have it.
  IF TG_TABLE_NAME = 'classification_dimension' THEN
    IF TG_OP = 'DELETE' THEN
      PERFORM public.emit_change('classification', OLD.id, OLD.org_id, NULL, NULL);
    ELSE
      PERFORM public.emit_change('classification', NEW.id, NEW.org_id, NULL, NULL);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('classification', OLD.dimension_id, OLD.org_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('classification', NEW.dimension_id, NEW.org_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- classification_dimension: every column the manager renders. Not listed: created_by, created_at,
-- updated_at.
DROP TRIGGER IF EXISTS classification_dimension_notify_change_upd ON public.classification_dimension;
CREATE TRIGGER classification_dimension_notify_change_upd
  AFTER UPDATE ON public.classification_dimension
  FOR EACH ROW WHEN (
    (OLD.key, OLD.label, OLD.description, OLD.multi, OLD.applies_to, OLD.position)
    IS DISTINCT FROM
    (NEW.key, NEW.label, NEW.description, NEW.multi, NEW.applies_to, NEW.position)
  )
  EXECUTE FUNCTION public.notify_classification_change();

DROP TRIGGER IF EXISTS classification_dimension_notify_change_insdel ON public.classification_dimension;
CREATE TRIGGER classification_dimension_notify_change_insdel
  AFTER INSERT OR DELETE ON public.classification_dimension
  FOR EACH ROW EXECUTE FUNCTION public.notify_classification_change();

-- classification_value: every column a value row and a chip render. Not listed: created_at.
DROP TRIGGER IF EXISTS classification_value_notify_change_upd ON public.classification_value;
CREATE TRIGGER classification_value_notify_change_upd
  AFTER UPDATE ON public.classification_value
  FOR EACH ROW WHEN (
    (OLD.value, OLD.label, OLD.color, OLD.enforcement, OLD.position)
    IS DISTINCT FROM
    (NEW.value, NEW.label, NEW.color, NEW.enforcement, NEW.position)
  )
  EXECUTE FUNCTION public.notify_classification_change();

DROP TRIGGER IF EXISTS classification_value_notify_change_insdel ON public.classification_value;
CREATE TRIGGER classification_value_notify_change_insdel
  AFTER INSERT OR DELETE ON public.classification_value
  FOR EACH ROW EXECUTE FUNCTION public.notify_classification_change();

-- classification_assignment: written as insert and delete only (a single-valued swap deletes the
-- prior row, then inserts), so there is no UPDATE trigger. A cascade from a deleted dimension or
-- value fires here too; identical notices inside one transaction are delivered once (NOTIFY
-- de-duplicates them), and the client coalesces the rest.
DROP TRIGGER IF EXISTS classification_assignment_notify_change_insdel ON public.classification_assignment;
CREATE TRIGGER classification_assignment_notify_change_insdel
  AFTER INSERT OR DELETE ON public.classification_assignment
  FOR EACH ROW EXECUTE FUNCTION public.notify_classification_change();

-- ── activity (#6129): a recorded entry in the org's Activity log. ────────────────────────────
-- authz_activity_log is append-only (authz_activity_log_worm, above): an INSERT is the only change
-- a reader can see appear, and the retention GC's prune removes rows older than any window the feed
-- offers, so only INSERT is hinted. ROUTING: the org's `oactivity:<org>` key, held only by a stream
-- whose actor may `view_activity` — what `activity.page` answers — never the org arm. The row's id
-- is a bigint, not a uuid, so the hint carries none (`id` NULL).
CREATE OR REPLACE FUNCTION public.notify_activity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.emit_change('activity', NULL, NEW.org_id, NULL, NULL);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS authz_activity_log_notify_change_ins ON public.authz_activity_log;
CREATE TRIGGER authz_activity_log_notify_change_ins
  AFTER INSERT ON public.authz_activity_log
  FOR EACH ROW EXECUTE FUNCTION public.notify_activity_change();

-- ── connectors: cloud_identities + connector_credentials (#6124) ──────────────────────────────
-- The credential-shaped notifier. Both tables carry `scoped_all` (above): an `org` row is the org's,
-- a `personal` row is its author's alone. So `u` is sent ONLY for a personal row — the routing
-- (lib/realtime/routing.ts `connectors`) then tells its author and nobody else, and an org row goes
-- to the org. Never both arms: a hint on the org key for a personal row would tell the org's members
-- that a member's personal credential changed. When an UPDATE moves a row between audiences (a share,
-- a demotion), the OLD audience is told too, so a board that showed the row refetches and drops it.
CREATE OR REPLACE FUNCTION public.notify_credential_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.emit_change(TG_ARGV[0], NEW.id, NEW.org_id,
      CASE WHEN NEW.scope = 'personal' THEN NEW.user_id END, NULL);
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change(TG_ARGV[0], OLD.id, OLD.org_id,
      CASE WHEN OLD.scope = 'personal' THEN OLD.user_id END, NULL);
  ELSE
    PERFORM public.emit_change(TG_ARGV[0], NEW.id, NEW.org_id,
      CASE WHEN NEW.scope = 'personal' THEN NEW.user_id END, NULL);
    IF (OLD.scope, OLD.org_id, OLD.user_id) IS DISTINCT FROM (NEW.scope, NEW.org_id, NEW.user_id) THEN
      PERFORM public.emit_change(TG_ARGV[0], OLD.id, OLD.org_id,
        CASE WHEN OLD.scope = 'personal' THEN OLD.user_id END, NULL);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- The columns the connectors board shows (lib/rpc/procedures/connectors.ts): the account's name,
-- health, last error and missing permissions, whether it was ever configured (`credentials`), and
-- its audience. Deliberately NOT listed: last_tested_at, cached_resources, cached_at,
-- verified_account_id and updated_at — the health sweep re-probes on a timer and writes those every
-- pass, and a re-probe that finds the same health must emit nothing.
DROP TRIGGER IF EXISTS cloud_identities_notify_change_upd ON public.cloud_identities;
CREATE TRIGGER cloud_identities_notify_change_upd
  AFTER UPDATE ON public.cloud_identities
  FOR EACH ROW WHEN (
    (OLD.name, OLD.status, OLD.is_verified, OLD.last_error, OLD.missing_permissions, OLD.credentials,
     OLD.scope, OLD.org_id, OLD.user_id)
    IS DISTINCT FROM
    (NEW.name, NEW.status, NEW.is_verified, NEW.last_error, NEW.missing_permissions, NEW.credentials,
     NEW.scope, NEW.org_id, NEW.user_id)
  )
  EXECUTE FUNCTION public.notify_credential_change('connectors');

DROP TRIGGER IF EXISTS cloud_identities_notify_change_insdel ON public.cloud_identities;
CREATE TRIGGER cloud_identities_notify_change_insdel
  AFTER INSERT OR DELETE ON public.cloud_identities
  FOR EACH ROW EXECUTE FUNCTION public.notify_credential_change('connectors');

-- api_key credentials: the board shows whether one exists, whether it verified, and its audience.
-- A re-save with the same verdict (a rotated secret) changes nothing the board shows.
DROP TRIGGER IF EXISTS connector_credentials_notify_change_upd ON public.connector_credentials;
CREATE TRIGGER connector_credentials_notify_change_upd
  AFTER UPDATE ON public.connector_credentials
  FOR EACH ROW WHEN (
    (OLD.is_verified, OLD.connector_id, OLD.scope, OLD.org_id, OLD.user_id)
    IS DISTINCT FROM
    (NEW.is_verified, NEW.connector_id, NEW.scope, NEW.org_id, NEW.user_id)
  )
  EXECUTE FUNCTION public.notify_credential_change('connectors');

DROP TRIGGER IF EXISTS connector_credentials_notify_change_insdel ON public.connector_credentials;
CREATE TRIGGER connector_credentials_notify_change_insdel
  AFTER INSERT OR DELETE ON public.connector_credentials
  FOR EACH ROW EXECUTE FUNCTION public.notify_credential_change('connectors');

-- ── connectors: auto-pairing (connector_pairings, lib/connectors/pairing.ts) ────────────────────────
-- A pairing is its MINTER's alone, in the org it was minted in: org- AND user-scoped, the
-- kubeconfig_mint_requests shape (unlike owner_all's OR). A teammate in the same org cannot read the
-- ids another person is about to connect, and the same person's sessions in another org cannot either.
-- Personal scope: org_id == user_id == current_owner, the same row set. NULL GUCs deny. The
-- unauthenticated redeem (`POST /api/connectors/pair`) and the sweep run on the service role and
-- filter on the code hash, the org and the cloud explicitly.
DO $$
BEGIN
  ALTER TABLE public.connector_pairings ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS owner_only ON public.connector_pairings;
  CREATE POLICY owner_only ON public.connector_pairings FOR ALL
    USING (org_id = current_setting('app.current_org', true)::uuid
           AND user_id = current_setting('app.current_owner', true)::uuid)
    WITH CHECK (org_id = current_setting('app.current_org', true)::uuid
           AND user_id = current_setting('app.current_owner', true)::uuid);
END $$;

-- The redeem is the one write the open sheet must hear about: it re-reads `connectors.pairing` and
-- fills its fields. The notice carries the org AND the minter, so lib/realtime/routing.ts
-- (`connectors`) sends it to `ou:<org>:<user>` alone — the minter's streams in that org, never the
-- org key. The id is the pairing's (the sheet's read handle); never the code, which no row holds.
-- Only the redeem emits: a mint (INSERT) changes nothing any page shows, and the sweep's DELETE
-- removes rows no sheet is reading any more.
CREATE OR REPLACE FUNCTION public.notify_connector_pairing_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.emit_change('connectors', NEW.id, NEW.org_id, NEW.user_id, NULL);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS connector_pairings_notify_change_upd ON public.connector_pairings;
CREATE TRIGGER connector_pairings_notify_change_upd
  AFTER UPDATE ON public.connector_pairings
  FOR EACH ROW WHEN (OLD.submitted_at IS DISTINCT FROM NEW.submitted_at)
  EXECUTE FUNCTION public.notify_connector_pairing_change();

-- ── connectors: the GitHub App installation (GIT-G3 follow-up, #8688) ────────────────────────────
-- The GitHub connector's card and sheet (lib/git/github-app/connector-state.ts), the repository
-- picker and Settings › General "Where the design lives" all read the org's installations, the
-- repositories they can see and a pending install request. GitHub changes them, through the webhook
-- (lib/git/webhooks/installation-events.ts) or the install callback (lib/git/github-app/binding.ts),
-- with no console page involved — so the change reaches an open page as a `connectors` hint, like a
-- cloud account's. Every one of these tables is ORG-bounded (`owner_all` above: the row's org or the
-- caller's personal org), so a notice carries `o` and never `u`, and the routing
-- (lib/realtime/routing.ts `connectors`) sends it to the org key: every member of the org reads the
-- org's installation.
--
-- The installation's own row: what the card shows (its status — installed, suspended, unsuspended,
-- removed — the account, the repository selection and the granted permissions). Not updated_at.
CREATE OR REPLACE FUNCTION public.notify_git_installation_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('connectors', OLD.id, OLD.org_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('connectors', NEW.id, NEW.org_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS git_installations_notify_change_upd ON public.git_installations;
CREATE TRIGGER git_installations_notify_change_upd
  AFTER UPDATE ON public.git_installations
  FOR EACH ROW WHEN (
    (OLD.status, OLD.account_login, OLD.account_type, OLD.repository_selection, OLD.permissions)
    IS DISTINCT FROM
    (NEW.status, NEW.account_login, NEW.account_type, NEW.repository_selection, NEW.permissions)
  )
  EXECUTE FUNCTION public.notify_git_installation_change();

DROP TRIGGER IF EXISTS git_installations_notify_change_insdel ON public.git_installations;
CREATE TRIGGER git_installations_notify_change_insdel
  AFTER INSERT OR DELETE ON public.git_installations
  FOR EACH ROW EXECUTE FUNCTION public.notify_git_installation_change();

-- A repository the installation gained, lost (`removed_at`), or that was renamed, re-defaulted or
-- made private. The notice names the INSTALLATION, not the repository: a sync of a thousand
-- repositories is one statement in one transaction, and Postgres folds identical NOTIFY payloads
-- within a transaction into one, so a whole sync is ONE hint. A re-sync that finds every repository
-- as it was changes no listed column and emits nothing (updated_at is not listed).
CREATE OR REPLACE FUNCTION public.notify_git_installation_repo_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.emit_change('connectors', OLD.git_installation_id, OLD.org_id, NULL, NULL);
  ELSE
    PERFORM public.emit_change('connectors', NEW.git_installation_id, NEW.org_id, NULL, NULL);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS git_installation_repos_notify_change_upd ON public.git_installation_repos;
CREATE TRIGGER git_installation_repos_notify_change_upd
  AFTER UPDATE ON public.git_installation_repos
  FOR EACH ROW WHEN (
    (OLD.removed_at IS NULL, OLD.full_name, OLD.default_branch, OLD.private)
    IS DISTINCT FROM
    (NEW.removed_at IS NULL, NEW.full_name, NEW.default_branch, NEW.private)
  )
  EXECUTE FUNCTION public.notify_git_installation_repo_change();

DROP TRIGGER IF EXISTS git_installation_repos_notify_change_insdel ON public.git_installation_repos;
CREATE TRIGGER git_installation_repos_notify_change_insdel
  AFTER INSERT OR DELETE ON public.git_installation_repos
  FOR EACH ROW EXECUTE FUNCTION public.notify_git_installation_repo_change();

-- An install request waiting for an owner of the GitHub organization ("Waiting for an owner" on the
-- card): recorded, or resolved. NOT checked_at or updated_at — the board's own read compares the
-- request with GitHub's list and stamps checked_at (lib/git/github-app/install-requests.ts), so a
-- notice on it would make every board read announce a change, and the board would re-read itself
-- forever. Resolving it `withdrawn` on a read emits once, and the re-read finds nothing left to write.
DROP TRIGGER IF EXISTS git_install_requests_notify_change_upd ON public.git_install_requests;
CREATE TRIGGER git_install_requests_notify_change_upd
  AFTER UPDATE ON public.git_install_requests
  FOR EACH ROW WHEN (
    (OLD.resolved_at IS NULL, OLD.resolution, OLD.account_login, OLD.requester_login, OLD.expires_at)
    IS DISTINCT FROM
    (NEW.resolved_at IS NULL, NEW.resolution, NEW.account_login, NEW.requester_login, NEW.expires_at)
  )
  EXECUTE FUNCTION public.notify_git_installation_change();

DROP TRIGGER IF EXISTS git_install_requests_notify_change_insdel ON public.git_install_requests;
CREATE TRIGGER git_install_requests_notify_change_insdel
  AFTER INSERT OR DELETE ON public.git_install_requests
  FOR EACH ROW EXECUTE FUNCTION public.notify_git_installation_change();

-- ── Operator read role (alethia_readonly) and its schema (ops_readonly) ─────────────────────────────
-- The production read path for reviewed operator queries (alethialabs-io/ops,
-- .github/workflows/prod-readonly-query.yml, which runs only checked-in .sql files). Least privilege
-- by construction:
--   * the role is granted NOTHING in `public` — no table, no sequence. It reads only the views in
--     `ops_readonly`, each of which names the columns it exposes and nothing else (no secret, no
--     sealed credential, no personal data unless a reviewed query needs it);
--   * the views are owned by the migrating role, so they read across organizations, which an
--     operator audit needs and an RLS-scoped connection could not do;
--   * NOLOGIN until the migrate runner sets a password from ALETHIA_READONLY_DB_PASSWORD; with that
--     unset (every self-host install by default) the role cannot sign in at all;
--   * read-only transactions, a statement timeout and two connections at most, as role defaults.
--     The query workflow ALSO opens every transaction READ ONLY itself — a role default is a default
--     the session could change, so it is a second layer, not the guarantee. The guarantee is that
--     nothing the role can reach is writable.
-- To expose a new view: add it here, `GRANT SELECT` it to alethia_readonly, and add the query that
-- needs it to the ops repo in the same review.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alethia_readonly') THEN
    CREATE ROLE alethia_readonly NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE alethia_readonly NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
ALTER ROLE alethia_readonly SET default_transaction_read_only = on;
ALTER ROLE alethia_readonly SET statement_timeout = '30s';
ALTER ROLE alethia_readonly SET idle_in_transaction_session_timeout = '60s';
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM alethia_readonly;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM alethia_readonly;

CREATE SCHEMA IF NOT EXISTS ops_readonly;
REVOKE ALL ON SCHEMA ops_readonly FROM PUBLIC;
GRANT USAGE ON SCHEMA ops_readonly TO alethia_readonly;

-- The keyless trust identifiers of each cloud connection: the public identifiers a cloud trust is
-- keyed on, never a token or a sealed credential (credentials.token is not selected).
CREATE OR REPLACE VIEW ops_readonly.cloud_identity_trust AS
SELECT
  ci.id,
  ci.org_id,
  ci.provider,
  ci.scope,
  ci.status,
  ci.is_verified,
  ci.created_at,
  ci.verified_account_id,
  ci.credentials->>'role_arn' AS role_arn,
  ci.credentials->>'account_id' AS account_id,
  ci.credentials->>'oidc_provider_arn' AS oidc_provider_arn,
  ci.credentials->>'tenant_id' AS tenant_id,
  ci.credentials->>'client_id' AS client_id,
  ci.credentials->>'subscription_id' AS subscription_id,
  ci.credentials->>'project_id' AS project_id,
  ci.credentials->'wif_config'->>'audience' AS wif_audience,
  ci.credentials->'wif_config'->>'service_account_impersonation_url' AS wif_service_account_url
FROM public.cloud_identities ci;
REVOKE ALL ON ops_readonly.cloud_identity_trust FROM PUBLIC;
GRANT SELECT ON ops_readonly.cloud_identity_trust TO alethia_readonly;

-- Organizations by id and slug, so an audit can tell its own test organizations from customers'.
-- No name, logo or metadata.
CREATE OR REPLACE VIEW ops_readonly.organizations AS
SELECT o.id, o.slug, o.created_at
FROM public.organization o;
REVOKE ALL ON ops_readonly.organizations FROM PUBLIC;
GRANT SELECT ON ops_readonly.organizations TO alethia_readonly;
