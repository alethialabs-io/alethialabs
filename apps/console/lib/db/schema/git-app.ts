// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub App and the pull-request loop (beta wave, spec git-app-pr-loop.md §4.8, seam GIT-S1 — the
// wave's only migration). The tables:
//
//  1. git_app_registrations  — a self-hosted control plane's own App: host, API base, app id, slug,
//                              client id, and its private key, webhook secret and client secret
//                              ENCRYPTED. The hosted service reads its App from configuration.
//  2. git_installations      — one installation of an App on one GitHub account, bound to ONE org.
//  3. git_installation_repos — the repositories an installation can see.
//  4. git_pull_requests      — a pull request the loop follows.
//  5. git_pr_plans           — one environment's plan of one pull request head.
//  6. git_webhook_deliveries — every delivery, claimed once by its delivery id.
//  7. git_install_requests   — an install an org member REQUESTED, waiting for an account owner
//                              (#8484, added after the seam).
//  8. git_app_registration_states — a self-hosted App setup started and not yet answered by GitHub
//                              (GIT-G8, #6882, added after the seam).
//
// THIS FILE DECIDES NOTHING. It is the shape the App core (GIT-G1), the webhook route (GIT-G2) and
// the PR loop (GIT-G5, G6) build on. Row security, and the triggers that keep each child row's
// `org_id` equal to its parent's, live in programmables.sql with the other policies.
//
// The host's identifiers (installation id, account id, repository id, check run id, comment id) are
// TEXT, as the GitProvider contract (lib/git/provider/git-provider.ts, `GitRepoRef`) carries them.
//
// `org_id` carries NO foreign key on any of them, for the reason cli_service_tokens.organization_id
// states: a community user's personal org is their profile id and has no `organization` row.

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { EncryptedSecret, GitInstallationPermissions } from "@/types/jsonb.types";
import { designProposals } from "./design-proposals";
import {
	gitAccountType,
	gitInstallationStatus,
	gitInstallRequestResolution,
	gitPrPlanStatus,
	gitPullRequestKind,
	gitPullRequestState,
	gitRepositorySelection,
	gitWebhookOutcome,
} from "./enums";
import { jobs } from "./jobs";
import { projectEnvironments } from "./project-environments";

const ts = () => timestamp({ withTimezone: true }).defaultNow().notNull();

/**
 * The tenant column of a CHILD table — one whose org is its parent's. The database derives it
 * (`derive_org_id_from_parent()` in programmables.sql overwrites it from the parent on every insert
 * and every move between parents), so the app never writes it. It is nullable in the drizzle type
 * for the reason `tenantOrg` in project-components.ts gives — that keeps it optional in
 * `$inferInsert` — and the `<table>_org_id_present` CHECK is what makes NULL unstorable. (Not
 * `_org_id_nn`: that suffix names the project component family, and
 * tests/integration/component-org-id.test.ts reads it as membership.)
 */
const derivedOrg = () => uuid();
/** The storage-level "every row has a tenant" guarantee for one child table (see `derivedOrg`). */
const derivedOrgRequired = (table: string, orgId: AnyPgColumn) =>
	check(`${table}_org_id_present`, sql`${orgId} IS NOT NULL`);

/**
 * A git commit id: 40 hex characters (SHA-1) or 64 (SHA-256 object format), lower-case as GitHub
 * returns them. Applied to every commit column in this file, so a branch name or an abbreviated SHA
 * cannot be stored where a commit is expected.
 */
const COMMIT_SHA = "'^[0-9a-f]{40}([0-9a-f]{24})?$'";

/**
 * A self-hosted control plane's own GitHub App (spec §4.5). Each control plane registers its own
 * App, because the webhook URL is per deployment; the instance-setup wizard (GIT-G8) creates the
 * row from GitHub's manifest-flow answer.
 *
 * `secrets` holds `private_key`, `webhook_secret` and `client_secret` as one AES-256-GCM envelope
 * (lib/crypto/secrets.ts). The app role has no access to this table at all (programmables.sql),
 * so it can only be read on the service role.
 */
export const gitAppRegistrations = pgTable(
	"git_app_registrations",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The web host, e.g. `github.com`. GitHub Enterprise Server is not offered at beta. */
		host: text().notNull(),
		/** The REST API base, e.g. `https://api.github.com`. */
		api_base_url: text().notNull(),
		app_id: text().notNull(),
		slug: text().notNull(),
		client_id: text().notNull(),
		secrets: jsonb().$type<EncryptedSecret>().notNull(),
		/**
		 * The App's name and the GitHub account that owns it, as GitHub returned them when the App was
		 * created (GIT-G8). Shown on the GitHub connector and used to build the App's settings URL. Null
		 * on a row written before G8, which nothing wrote.
		 */
		name: text(),
		owner_login: text(),
		owner_type: gitAccountType(),
		/** The instance admin who created it. No FK, like `jobs.user_id`. */
		created_by: uuid().notNull(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		unique("git_app_registrations_host_app_id_key").on(t.host, t.app_id),
		unique("git_app_registrations_host_slug_key").on(t.host, t.slug),
	],
);

/**
 * A self-hosted App setup that an instance admin STARTED and GitHub has not yet answered (GIT-G8,
 * lib/git/app-registration/state.ts). One row per start.
 *
 * The `state` GitHub carries is `<id>.<HMAC of the id under the auth secret>`, so nothing secret is
 * stored here: the row says who started, from which org, for which owner and name, and until when.
 * `consumed_at` is set once, by the callback that redeems it, before the one-time code is exchanged;
 * a second callback with the same state finds it set. A started setup expires after one hour, GitHub's
 * own limit for the manifest flow. Service role only (programmables.sql), like the registrations.
 */
export const gitAppRegistrationStates = pgTable(
	"git_app_registration_states",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The org the setup was started from; the callback returns there. No FK, as above. */
		org_id: uuid().notNull(),
		/** That org's slug when the setup started, for the return path. */
		return_slug: text().notNull(),
		/** The instance admin who started it, and the only person who may finish it. */
		started_by: uuid().notNull(),
		/** `organization`: registered under `owner_login`; `user`: under the person's own account. */
		owner_type: gitAccountType().notNull(),
		owner_login: text(),
		app_name: text().notNull(),
		created_at: ts(),
		expires_at: timestamp({ withTimezone: true }).notNull(),
		consumed_at: timestamp({ withTimezone: true }),
	},
	(t) => [
		check(
			"git_app_registration_states_owner_shape",
			sql`(${t.owner_type} = 'organization') = (${t.owner_login} IS NOT NULL)`,
		),
		check("git_app_registration_states_name_length", sql`char_length(${t.app_name}) BETWEEN 1 AND 34`),
		check("git_app_registration_states_expiry", sql`${t.expires_at} > ${t.created_at}`),
		index("idx_git_app_registration_states_open").on(t.expires_at),
	],
);

/**
 * One installation of an App on one GitHub account (spec §4.5, §4.6).
 *
 * `registration_id` is null for the hosted service's App, which is configuration, not a row.
 * ONE installation binds to ONE org: the unique index is on the App and the host's installation
 * id, so binding a second org is a constraint violation, not a check someone has to remember.
 * `permissions` is what GitHub granted at the last install or update event, kept so a missing
 * permission can be named instead of failing at use.
 */
export const gitInstallations = pgTable(
	"git_installations",
	{
		id: uuid().primaryKey().defaultRandom(),
		registration_id: uuid().references(() => gitAppRegistrations.id, { onDelete: "cascade" }),
		installation_id: text().notNull(),
		account_id: text().notNull(),
		account_login: text().notNull(),
		account_type: gitAccountType().notNull(),
		repository_selection: gitRepositorySelection().notNull(),
		org_id: uuid().notNull(),
		/** The Alethia user whose install callback bound it. No FK, like `jobs.user_id`. */
		installed_by: uuid().notNull(),
		status: gitInstallationStatus().notNull(),
		permissions: jsonb().$type<GitInstallationPermissions>().default({}).notNull(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		// Two NULL registration ids are distinct in a unique index, so the hosted App's NULL is
		// coalesced to one value: without that, the hosted App's installations would be unconstrained.
		uniqueIndex("uq_git_installations_app_installation").on(
			sql`coalesce("registration_id", '00000000-0000-0000-0000-000000000000'::uuid)`,
			t.installation_id,
		),
		index("idx_git_installations_org").on(t.org_id),
	],
);

/**
 * An install of the App that a member of a GitHub organization REQUESTED and an owner of that
 * organization has not yet approved (#8484). GitHub creates no installation for a request, so there is
 * nothing in `git_installations` to show; this row is what lets the GitHub connector keep saying
 * "Waiting for an owner" after the redirect that reported it.
 *
 * Written only by the install callback, after the single-use state proved the person started the
 * install in this org. The GitHub fields are what `GET /app/installation-requests` said about the
 * request that person made, and are null when it could not be matched to them: such a row still shows
 * as pending until it expires, it just cannot be resolved by a webhook.
 *
 * A request stops being pending in one of the ways `git_install_request_resolution` names; the row is
 * kept. At most one request per org and App is pending at a time (`uq_git_install_requests_open`), so
 * a second request replaces the first.
 */
export const gitInstallRequests = pgTable(
	"git_install_requests",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The App requested; null for the hosted service's App, as on `git_installations`. */
		registration_id: uuid().references(() => gitAppRegistrations.id, { onDelete: "cascade" }),
		org_id: uuid().notNull(),
		/** The Alethia user whose install callback recorded it. No FK, like `jobs.user_id`. */
		requested_by: uuid().notNull(),
		/** GitHub's installation request id. */
		request_id: text(),
		/** The GitHub account the install was requested on. */
		account_id: text(),
		account_login: text(),
		/** The GitHub user who made the request. */
		requester_id: text(),
		requester_login: text(),
		/** When the connector stops showing the request even if nothing resolved it. */
		expires_at: timestamp({ withTimezone: true }).notNull(),
		/** When the request was last compared with GitHub's list of pending requests. */
		checked_at: timestamp({ withTimezone: true }),
		resolved_at: timestamp({ withTimezone: true }),
		resolution: gitInstallRequestResolution(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("git_install_requests_resolved_shape", sql`(${t.resolved_at} IS NULL) = (${t.resolution} IS NULL)`),
		uniqueIndex("uq_git_install_requests_open")
			.on(sql`coalesce("registration_id", '00000000-0000-0000-0000-000000000000'::uuid)`, t.org_id)
			.where(sql`${t.resolved_at} IS NULL`),
		index("idx_git_install_requests_account").on(t.account_id).where(sql`${t.resolved_at} IS NULL`),
	],
);

/**
 * A repository an installation can see. `removed_at` is set when the installation loses it (the
 * account deselects it, or it is deleted or transferred) and the row is kept, because pull requests
 * and projects still name it. `org_id` is the installation's, and the database derives it.
 */
export const gitInstallationRepos = pgTable(
	"git_installation_repos",
	{
		id: uuid().primaryKey().defaultRandom(),
		git_installation_id: uuid()
			.notNull()
			.references(() => gitInstallations.id, { onDelete: "cascade" }),
		/** The installation's org, derived by the database (see `derivedOrg`). */
		org_id: derivedOrg(),
		provider_repo_id: text().notNull(),
		/** `owner/name` as the host calls it today. It changes on a rename; `provider_repo_id` does not. */
		full_name: text().notNull(),
		default_branch: text().notNull(),
		private: boolean().notNull(),
		/**
		 * When the repository was last pushed to, as GitHub's listing says or a `push` delivery stamps it;
		 * null until either has. The create page's picker lists the most recently pushed first.
		 */
		pushed_at: timestamp({ withTimezone: true }),
		removed_at: timestamp({ withTimezone: true }),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		derivedOrgRequired("git_installation_repos", t.org_id),
		unique("git_installation_repos_installation_repo_key").on(t.git_installation_id, t.provider_repo_id),
		index("idx_git_installation_repos_org").on(t.org_id),
	],
);

/**
 * A pull request the loop follows (spec §4.4). One row per pull request, updated as it moves:
 * `head_sha` is its current head, `check_run_id` the "Alethia plan" check on that head, and
 * `comment_id` the one summary comment edited in place. `is_fork` is true when the head repository
 * differs from the base; such a pull request is never planned and never receives a token (§4.6).
 *
 * The author and merger are the host's user id and login: the merger is matched to an Alethia user
 * through Better Auth's GitHub `account` row when a merge is considered as an approval (GIT-G6).
 */
export const gitPullRequests = pgTable(
	"git_pull_requests",
	{
		id: uuid().primaryKey().defaultRandom(),
		repo_id: uuid()
			.notNull()
			.references(() => gitInstallationRepos.id, { onDelete: "cascade" }),
		/** The repository's org, derived by the database (see `derivedOrg`). */
		org_id: derivedOrg(),
		number: integer().notNull(),
		head_sha: text().notNull(),
		base_ref: text().notNull(),
		state: gitPullRequestState().notNull(),
		kind: gitPullRequestKind().notNull(),
		/** The proposal a `proposal` pull request carries. */
		proposal_id: uuid().references((): AnyPgColumn => designProposals.id, { onDelete: "set null" }),
		check_run_id: text(),
		comment_id: text(),
		is_fork: boolean().notNull(),
		author_id: text(),
		author_login: text(),
		merged_by_id: text(),
		merged_by_login: text(),
		merge_commit_sha: text(),
		merged_at: timestamp({ withTimezone: true }),
		/**
		 * How the pull request was opened (#8482): `board`, `cli` or `mcp:<OAuth client id>` when Alethia's
		 * own writer opened it (recorded at open time, authoritative), `rescan` for a re-scan's pull
		 * request, `push` for one a person opened from a branch they pushed. NULL while a pull request on
		 * one of Alethia's own branches has been seen by the webhook but not yet recorded by its writer,
		 * and on rows from before #8482. The first value recorded is kept. Display only — never an
		 * authorization input (lib/git/pr-loop/opened-via.ts).
		 */
		opened_via: text(),
		/** The Alethia user Alethia's writer acted for when it opened the pull request. No FK, like `jobs.user_id`. */
		opened_for_user_id: uuid(),
		/**
		 * The client an `alethia-agent` marker in the pull request's BODY names, as the webhook last saw it.
		 * Anyone who can edit the body can write it, so it is ADVISORY: shown, never trusted, never an
		 * authorization input.
		 */
		agent_hint: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		derivedOrgRequired("git_pull_requests", t.org_id),
		check(
			"git_pull_requests_opened_via_shape",
			// The length is a separate test: a Postgres regex repetition count stops at 255 (RE_DUPMAX), so
			// `{1,512}` fails at evaluation time, not when the constraint is added.
			sql`opened_via IS NULL OR (opened_via ~ '^(board|cli|push|rescan|mcp:[^[:cntrl:]]+)$' AND char_length(opened_via) <= 516)`,
		),
		check("git_pull_requests_agent_hint_length", sql`agent_hint IS NULL OR char_length(agent_hint) <= 128`),
		unique("git_pull_requests_repo_number_key").on(t.repo_id, t.number),
		index("idx_git_pull_requests_org").on(t.org_id),
		index("idx_git_pull_requests_proposal").on(t.proposal_id),
		check("git_pull_requests_number_positive", sql`${t.number} > 0`),
		check("git_pull_requests_head_sha_commit", sql.raw(`head_sha ~ ${COMMIT_SHA}`)),
		check(
			"git_pull_requests_merge_commit_sha_commit",
			sql.raw(`merge_commit_sha IS NULL OR merge_commit_sha ~ ${COMMIT_SHA}`),
		),
		// A merged pull request says when, and by which commit; nothing else carries either.
		check(
			"git_pull_requests_merged_shape",
			sql`(${t.state} = 'merged') = (${t.merged_at} IS NOT NULL AND ${t.merge_commit_sha} IS NOT NULL)`,
		),
	],
);

/**
 * One environment's plan of one pull request head (spec §4.4, §4.6).
 *
 * These are the facts a merge is checked against before it can stand as an approval: the head
 * planned, the blob of the design file at that head, the design revision the plan was computed
 * against, and the PLAN job with its digest. A new head gets new rows; the old ones are
 * `superseded`, not rewritten, so what a check said about a head stays answerable.
 */
export const gitPrPlans = pgTable(
	"git_pr_plans",
	{
		id: uuid().primaryKey().defaultRandom(),
		pull_request_id: uuid()
			.notNull()
			.references(() => gitPullRequests.id, { onDelete: "cascade" }),
		/** The pull request's org, derived by the database (see `derivedOrg`). */
		org_id: derivedOrg(),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		head_sha: text().notNull(),
		/** The host's blob id of the design file at `head_sha` (`GitFile.blobSha`). */
		file_blob_sha: text().notNull(),
		/** `designRevision()` of the environment when the plan was queued. */
		design_revision: text(),
		plan_job_id: uuid().references((): AnyPgColumn => jobs.id, { onDelete: "set null" }),
		/** The plan digest from the PLAN job's verify receipt, once it has one. */
		plan_sha256: text(),
		status: gitPrPlanStatus().notNull(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		derivedOrgRequired("git_pr_plans", t.org_id),
		unique("git_pr_plans_pull_request_env_head_key").on(t.pull_request_id, t.environment_id, t.head_sha),
		index("idx_git_pr_plans_org").on(t.org_id),
		index("idx_git_pr_plans_plan_job").on(t.plan_job_id),
		check("git_pr_plans_head_sha_commit", sql.raw(`head_sha ~ ${COMMIT_SHA}`)),
		check(
			"git_pr_plans_plan_sha256_hex",
			sql`${t.plan_sha256} IS NULL OR ${t.plan_sha256} ~ '^[0-9a-f]{64}$'`,
		),
	],
);

/**
 * Every webhook delivery, claimed by its delivery id (spec §4.6). The route (GIT-G2) is to insert
 * the row only after the signature over the raw body verified; the unique key on `delivery_id` is
 * what makes a second delivery with the same id fail to claim it.
 *
 * `installation_id` is the host's id as the verified payload states it; `git_installation_id` is
 * our row for it, null when no bound installation matches (the delivery is then `ignored`), and
 * `org_id` is that installation's org. Written and read on the service role only (programmables.sql):
 * the route runs before any user is known.
 */
export const gitWebhookDeliveries = pgTable(
	"git_webhook_deliveries",
	{
		id: uuid().primaryKey().defaultRandom(),
		delivery_id: text().notNull(),
		/** The App the delivery was signed for; null for the hosted service's App. */
		registration_id: uuid().references(() => gitAppRegistrations.id, { onDelete: "set null" }),
		event: text().notNull(),
		action: text(),
		installation_id: text(),
		git_installation_id: uuid().references(() => gitInstallations.id, { onDelete: "set null" }),
		org_id: uuid(),
		outcome: gitWebhookOutcome().default("received").notNull(),
		received_at: ts(),
		processed_at: timestamp({ withTimezone: true }),
		created_at: ts(),
	},
	(t) => [
		unique("git_webhook_deliveries_delivery_id_key").on(t.delivery_id),
		index("idx_git_webhook_deliveries_outcome").on(t.outcome, t.received_at),
		check(
			"git_webhook_deliveries_processed_shape",
			sql`(${t.outcome} = 'received') = (${t.processed_at} IS NULL)`,
		),
	],
);

export type GitAppRegistration = typeof gitAppRegistrations.$inferSelect;
export type GitAppRegistrationState = typeof gitAppRegistrationStates.$inferSelect;
export type GitInstallation = typeof gitInstallations.$inferSelect;
export type GitInstallRequest = typeof gitInstallRequests.$inferSelect;
export type GitInstallationRepo = typeof gitInstallationRepos.$inferSelect;
export type GitPullRequest = typeof gitPullRequests.$inferSelect;
export type GitPrPlan = typeof gitPrPlans.$inferSelect;
export type GitWebhookDelivery = typeof gitWebhookDeliveries.$inferSelect;
