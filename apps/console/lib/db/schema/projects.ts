// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	boolean,
	check,
	index,
	numeric,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { WebhookCaConsumer } from "@/lib/addons/webhook-ca-consumers";
import { projectManagementMode } from "./enums";
import { gitInstallationRepos } from "./git-app";
import { cloudIdentities } from "./identities";

// Project — a declarative infrastructure config a user writes; the top-level **Project** under
// an org. M1: a project is an *app* that owns N
// environments (project_environments) — the environment identity (name/stage) and the
// per-environment provisioning `status` live in project_environments. region / iac_version carry
// NO default: multi-cloud means the provider dictates valid regions, and the IaC version is
// chosen explicitly.
export const projects = pgTable(
	"projects",
	{
		id: uuid().primaryKey().defaultRandom(),
		user_id: uuid().notNull(),
		// Coarse tenancy scope (RLS blast wall); community org_id = user_id via trigger.
		org_id: uuid(),
		cloud_identity_id: uuid().references(() => cloudIdentities.id, {
			onDelete: "set null",
		}),
		// Display name, and the CLI's addressing token — `alethia project get <name>`
		// resolves on this. UNIQUE per org, case-insensitively (see the index below).
		project_name: text().notNull(),
		// URL slug (C2), unique per org. Nullable for the additive add + backfill
		// (migration 0023); the app always sets it on create.
		slug: text(),
		// The name every cloud and cluster object of this project is derived from (tfvars
		// `project_name`, the kubeconfig context, the BYO AppProject). Set once at create to the
		// project's slug, and never recomputed: a rename keeps it. NULL on a project created before
		// it existed, whose objects keep being named from `project_name` exactly as they always were
		// (renaming them would be a migration of live resources).
		resource_name: text(),
		region: text().notNull(),
		iac_version: text().notNull(),
		estimated_monthly_cost: numeric({ precision: 12, scale: 2, mode: "number" }),
		// Workloads this project runs that are NOT marketplace add-ons but whose admission webhook
		// needs the cert-manager controller for its CA (#4990) — KServe, from the AI Workloads
		// starter. Set at create time by the template; emitted on the config snapshot as
		// `webhook_ca_consumers` (only when non-empty) so the runner installs cert-manager
		// issuer-free. See lib/addons/webhook-ca-consumers.ts.
		webhook_ca_consumers: text()
			.array()
			.$type<WebhookCaConsumer[]>()
			.default([])
			.notNull(),
		// Who writes this project's component tables (git wave spec §4.3). `ui` is today's
		// behaviour. `git` makes `design_path` on `design_branch` of `design_repo_id` the truth, with
		// the sync after a push as the only writer, and records the commit it last synced. The repo,
		// branch and path are set while a ui → git switch is proposed and the mode flips only when
		// that pull request merges and its first sync plans no change, so they may be set under `ui`;
		// under `git` they must be (the CHECK below). Loop configuration lives here, never in the
		// pull request head.
		management_mode: projectManagementMode().default("ui").notNull(),
		design_repo_id: uuid().references((): AnyPgColumn => gitInstallationRepos.id, {
			onDelete: "set null",
		}),
		design_branch: text(),
		design_path: text(),
		last_synced_sha: text(),
		// GIT-G12: a push to one of the project's source repositories re-scans it and opens a re-scan
		// pull request when the inferred stack changed (lib/git/rescan/**). Opt-in, off by default, and
		// refused on the Hobby plan at the trigger whatever this column says.
		rescan_on_push: boolean().default(false).notNull(),
		// #8483: which environments get a candidate PLAN on a pull request, by environment id. NULL
		// is the default: every environment the pull request changes. A list limits it — staging on
		// the pull request, production at the merge — and every other changed environment is named on
		// the check and the comment as skipped by this setting (lib/git/pr-loop/plan-environments.ts).
		// Ids, not names, so renaming an environment keeps it selected; an id whose environment was
		// deleted selects nothing and is dropped when the setting is read. Never empty (the CHECK):
		// "plan nothing on a pull request" is not a setting this column can express by accident.
		pr_plan_environments: uuid().array(),
		// The idempotency key the create request that made this project carried, as SHA-256 hex over
		// the surface, the organization, the caller and the key (never the key itself), and the
		// SHA-256 of that request. NULL when the create carried no key. Unique per organization (the
		// partial index below), so two creates with one key cannot both commit: the loser's insert
		// fails on the index and it is answered from the winner (lib/projects/create.ts).
		create_key_sha256: text(),
		create_request_sha256: text(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		// A git-managed project names the file that is its truth. Removing the repository row (it is
		// set null on delete) is therefore refused while the project is git-managed: it has to be
		// switched back to `ui` first, which is the owner action the spec describes.
		check(
			"projects_git_mode_names_its_file",
			sql`${t.management_mode} <> 'git' OR (${t.design_repo_id} IS NOT NULL AND ${t.design_branch} IS NOT NULL AND ${t.design_path} IS NOT NULL)`,
		),
		check(
			"projects_last_synced_sha_commit",
			sql`${t.last_synced_sha} IS NULL OR ${t.last_synced_sha} ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'`,
		),
		check(
			"projects_pr_plan_environments_not_empty",
			sql`${t.pr_plan_environments} IS NULL OR cardinality(${t.pr_plan_environments}) > 0`,
		),
		// Both hashes or neither, each 64 lowercase hex.
		check(
			"projects_create_key_shape",
			sql`(${t.create_key_sha256} IS NULL) = (${t.create_request_sha256} IS NULL) AND (${t.create_key_sha256} IS NULL OR (${t.create_key_sha256} ~ '^[0-9a-f]{64}$' AND ${t.create_request_sha256} ~ '^[0-9a-f]{64}$'))`,
		),
		unique("projects_org_id_slug_key").on(t.org_id, t.slug),
		// #3145. `project_name` carried NO uniqueness, and duplicates were the DESIGNED
		// behaviour of two write paths: create de-duplicated the SLUG and inserted the name
		// verbatim, and rename deliberately let one project take another's name. So
		// `alethia project get <name>` resolved a non-unique filter and silently returned
		// the oldest match — reading the wrong project's region, cluster endpoint and apps
		// repo. For a provisioning tool that is worse than an error, so the ambiguity is
		// removed at the source rather than reported at the edge.
		//
		// CASE-INSENSITIVE deliberately. `slugify` NFKD-folds and lowercases, so "Api" and
		// "api" already collapse to the same slug and become `api` / `api-2` — two projects
		// whose names differ only in case are the confusing case, not a legitimate one.
		//
		// `org_id` is nullable in the column list and is nonetheless safe to key on: every
		// insert into `projects` fires the `projects_set_org_id` BEFORE INSERT trigger
		// (programmables.sql), which coalesces to the session org and then to `user_id`,
		// itself NOT NULL. programmables.sql also backfills any historical NULL on every
		// migrate run — which is why migration 0150 does that backfill FIRST: migrations run
		// BEFORE programmables (scripts/migrate.mjs), so without it that later UPDATE could
		// collide two NULL-org rows into this index and fail the whole migrate step.
		uniqueIndex("projects_org_id_project_name_key").on(
			t.org_id,
			sql`lower(${t.project_name})`,
		),
		uniqueIndex("projects_org_id_create_key")
			.on(t.org_id, t.create_key_sha256)
			.where(sql`${t.create_key_sha256} IS NOT NULL`),
		index("idx_projects_user").on(t.user_id),
		index("idx_projects_org").on(t.org_id),
		index("idx_projects_cloud_identity").on(t.cloud_identity_id),
		// Cursor paging (lib/cli/paging.ts) — same shape as idx_jobs_org_cursor. The project
		// list (`GET /api/cli/configurations`) already orders by created_at DESC within an
		// org; this adds the id tiebreak the keyset predicate compares on, so the page query
		// is one range scan and not a scan plus a sort.
		index("idx_projects_org_cursor").on(
			t.org_id,
			t.created_at.desc(),
			t.id.desc(),
		),
	],
);

/**
 * A project as anything outside the create reads it: every column but the create key and its
 * request hash, which only lib/projects/create.ts compares and nothing returns
 * (lib/queries/project-columns.ts).
 */
export type Project = Omit<typeof projects.$inferSelect, "create_key_sha256" | "create_request_sha256">;
export type NewProject = typeof projects.$inferInsert;
