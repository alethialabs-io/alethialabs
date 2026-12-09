-- 0213: the per-environment OpenTofu engine (IAC-P2c, #9062; docs/design/iac-engine-selection.md §3.1,
-- §3.3) — an optional pin and the ratchet, with the job that set it, back-filled.
--
-- ── Why one statement is hand-inserted ──
--
-- drizzle-kit generated the six ALTER statements below; they are kept verbatim and in their generated
-- order, and the generated snapshot (meta/0213_snapshot.json) is kept as-is, since it describes the
-- end state. The one UPDATE after them is inserted by hand, per 0141's, 0150's, 0153's and 0173's
-- convention, because a back-fill is data and drizzle-kit does not generate data.
--
-- The back-fill sets `engine_last_applied` (and `engine_last_applied_job_id`) for every environment
-- from its LATEST terminal (SUCCESS, FAILED, CANCELLED) state-writing (DEPLOY, DESTROY, STATE_SURGERY)
-- job that recorded an engine: the signed receipt's `tofu_version` first, the unsigned
-- `execution_metadata.iac_engine.ran` second, each used only when it is one exact version (so the
-- CHECK constraints above can never abort the migration). A failed or cancelled apply counts: it may
-- already have written state with that engine. Latest by time, not max by version, because SQL here
-- cannot compare versions, and before P2 no environment's engine ever went down.
--
-- `engine_pin` is NOT back-filled: `projects.iac_version` was requested and never honoured, and
-- since #9075 it holds the default on every new project, so it is not a pin.
--
-- The migration runs in ONE transaction: the columns and their back-fill land together or not at all.
ALTER TABLE "project_environments" ADD COLUMN "engine_pin" text;--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN "engine_last_applied" text;--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN "engine_last_applied_job_id" uuid;--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_engine_last_applied_job_id_jobs_id_fk" FOREIGN KEY ("engine_last_applied_job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_engine_pin_version" CHECK (engine_pin IS NULL OR engine_pin ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$');--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_engine_last_applied_version" CHECK (engine_last_applied IS NULL OR engine_last_applied ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$');--> statement-breakpoint
UPDATE "project_environments" pe
   SET "engine_last_applied" = latest.engine,
       "engine_last_applied_job_id" = latest.job_id
  FROM (
    SELECT DISTINCT ON (r.environment_id) r.environment_id, r.job_id, r.engine
      FROM (
        SELECT j.environment_id,
               j.id AS job_id,
               j.created_at,
               COALESCE(
                 CASE WHEN j.execution_metadata #>> '{verify_receipt,receipt,tofu_version}' ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
                      THEN j.execution_metadata #>> '{verify_receipt,receipt,tofu_version}' END,
                 CASE WHEN j.execution_metadata #>> '{iac_engine,ran}' ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
                      THEN j.execution_metadata #>> '{iac_engine,ran}' END
               ) AS engine
          FROM "jobs" j
         WHERE j.environment_id IS NOT NULL
           AND j.job_type IN ('DEPLOY', 'DESTROY', 'STATE_SURGERY')
           AND j.status IN ('SUCCESS', 'FAILED', 'CANCELLED')
      ) r
     WHERE r.engine IS NOT NULL
     ORDER BY r.environment_id, r.created_at DESC, r.job_id DESC
  ) latest
 WHERE pe.id = latest.environment_id;
