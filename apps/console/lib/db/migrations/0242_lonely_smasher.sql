ALTER TABLE "project_services" ADD COLUMN "public" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_services" ADD COLUMN "hostname" text;--> statement-breakpoint
ALTER TABLE "project_services" ADD CONSTRAINT "project_services_hostname_label" CHECK (hostname IS NULL OR hostname ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$');--> statement-breakpoint
ALTER TABLE "project_services" ADD CONSTRAINT "project_services_hostname_public_only" CHECK (hostname IS NULL OR public);--> statement-breakpoint
-- Backfill (#10685, the design contract's migration rule for `public`). Before this column the
-- renderer gave EVERY service an Ingress at <name>.<domain> whenever its environment's design named
-- a domain (manifests.FromServices: host set iff Options.Domain, which is project_dns.domain_name, is
-- non-empty). So a service whose (project, environment) has a non-empty domain_name is marked public,
-- and no hostname that answers today is taken away; every other service keeps the default, private.
-- Bounded to exactly those rows, and idempotent: it only ever sets false to true on the same
-- condition, so a second run changes nothing.
UPDATE "project_services" AS s
   SET "public" = true
  FROM "project_dns" AS d
 WHERE d."project_id" = s."project_id"
   AND d."environment_id" IS NOT DISTINCT FROM s."environment_id"
   AND d."domain_name" IS NOT NULL
   AND d."domain_name" <> ''
   AND s."public" = false;
