ALTER TABLE "alert_rules" ALTER COLUMN "throttle_seconds" SET DEFAULT 300;--> statement-breakpoint
ALTER TABLE "alert_channels" ADD COLUMN "retired_reason" text;--> statement-breakpoint
ALTER TABLE "alert_channels" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "alert_channels" ADD COLUMN "owners_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "alert_deliveries" ADD COLUMN "latch_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_alert_deliveries_latch" ON "alert_deliveries" USING btree ("latch_key") WHERE latch_key IS NOT NULL;--> statement-breakpoint
-- Slack, Rocket.Chat and Discord are no longer offered (lib/alerts/destination-types.ts). Their
-- destinations are DISABLED AND KEPT, never deleted: history and bindings stay readable, and the
-- console says why the row is off. The owners are emailed once by the alert scheduler
-- (lib/alerts/retirement.ts), which claims rows whose owners_notified_at is NULL. The enum values
-- stay: Postgres cannot drop an enum value in place.
UPDATE "alert_channels"
   SET "enabled" = false, "retired_reason" = 'type_removed', "retired_at" = now(), "updated_at" = now()
 WHERE "type" IN ('slack', 'rocketchat', 'discord') AND "retired_reason" IS NULL;--> statement-breakpoint
-- Rules follow the catalog (lib/alerts/catalog.ts):
--   * system.job.failed is split by job type into system.deploy.failed / system.destroy.failed /
--     system.plan.failed, so a rule on it keeps every failure it can still receive;
--   * a system.job.* glob also gets the three new keys (it no longer matches a failure);
--   * system.cost.budget_threshold (and a system.cost.* glob) becomes system.usage.threshold;
--   * keys that never fired, or that the catalog no longer offers a customer (support cases), are
--     removed. system.project.drift stays: it is listed again once drift detection emits it.
-- A rule left with no pattern at all is disabled, not deleted.
UPDATE "alert_rules" AS r
   SET "event_patterns" = rewritten.patterns, "updated_at" = now()
  FROM (
	SELECT ar.id,
	       coalesce(array_agg(DISTINCT x.p ORDER BY x.p) FILTER (WHERE x.p IS NOT NULL), '{}'::text[]) AS patterns
	  FROM "alert_rules" ar
	 CROSS JOIN LATERAL unnest(ar.event_patterns) AS u(p)
	  LEFT JOIN LATERAL unnest(CASE
		WHEN u.p = 'system.job.failed' THEN ARRAY['system.deploy.failed', 'system.destroy.failed', 'system.plan.failed']
		WHEN u.p = 'system.job.*' THEN ARRAY['system.job.*', 'system.deploy.failed', 'system.destroy.failed', 'system.plan.failed']
		WHEN u.p IN ('system.cost.budget_threshold', 'system.cost.*') THEN ARRAY['system.usage.threshold']
		WHEN u.p IN (
			'authz.policy.override', 'system.member.suspended', 'system.identity.rotated',
			'system.cost.spend_spike', 'system.cost.overage', 'system.runner.stalled', 'system.runner.exhausted',
			'system.auth.sso_failed', 'system.auth.new_device', 'system.auth.login_blocked'
		) OR u.p LIKE 'system.support.%' THEN ARRAY[]::text[]
		ELSE ARRAY[u.p]
	  END) AS x(p) ON true
	 WHERE ar.event_patterns && ARRAY[
		'system.job.failed', 'system.job.*', 'system.cost.budget_threshold', 'system.cost.*',
		'authz.policy.override', 'system.member.suspended', 'system.identity.rotated',
		'system.cost.spend_spike', 'system.cost.overage', 'system.runner.stalled', 'system.runner.exhausted',
		'system.auth.sso_failed', 'system.auth.new_device', 'system.auth.login_blocked',
		'system.support.*', 'system.support.case.*', 'system.support.case.opened', 'system.support.case.replied',
		'system.support.case.resolved', 'system.support.case.reopened', 'system.support.case.closed',
		'system.support.case.assigned'
	 ]::text[]
	 GROUP BY ar.id
  ) AS rewritten
 WHERE r.id = rewritten.id;--> statement-breakpoint
UPDATE "alert_rules" SET "enabled" = false, "updated_at" = now()
 WHERE "event_patterns" = '{}'::text[] AND "enabled" = true;
