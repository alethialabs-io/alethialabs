// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The preview table (GP-D2-04, #10693): one row per preview environment, the running copy a pull
// request gets in its own namespace on the non-production cluster, torn down when the pull request
// closes or its time runs out.
//
//  previews — one row per preview's lifetime: which environment it derives from, which repository and
//             pull request (provider, repository id, number, branch, whether it comes from a fork), the
//             head commit as last deployed, the cluster and namespace it runs in, its URL as a host name,
//             its state, its time to live (`expires_at`, who last extended it, and a hard cap), the
//             reference to its cost line, who or what opened it, and, once it ended, why, who ended it
//             and the job that tore it down.
//
// A PREVIEW IS NOT AN ENVIRONMENT ROW. It provisions no infrastructure: it is a namespace on the
// cluster of the environment it derives from (R-28: previews share the non-production cluster), and
// Deployments lists it under that environment's "Previews". Its deploys are ordinary delivery units
// in that environment: `deployments` rows (#10789) whose `environment_id` is this row's
// `environment_id` and whose `preview_pull_request` is this row's `pull_request_number`, with their
// `deployment_revisions`. That pair is the join; `uq_previews_live_environment_number` makes it name
// at most one live preview, as `uq_deployments_live_unit` makes it name at most one live unit per
// service. No column on the deployment tables changes.
//
// HISTORY IS KEPT, BY THE DATABASE (programmables.sql, "The preview table"). What was opened
// (environment, repository, pull request, branch, fork, namespace, opener, hard cap) is immutable. The
// cluster and the pull request may only be cleared, by their deletion; a live preview that loses its
// cluster is ended here as `torn_down` / `cluster_removed`. The URL and the cost line reference are
// set once. A time-to-live change records who changed it. A finished preview is frozen. No row can be
// deleted directly: rows leave only with their environment or project.
//
// THE CLOSED SETS. Text + CHECK, generated from the lists below (not pgEnum, so a change is a
// constraint swap). The provider is `git_provider`, the git tables' own enum. No Go side has a preview
// state or end-reason vocabulary yet (the renderer, packages/core/argocd/applicationset_preview.go,
// has no caller). The one Go fact reused is the namespace rule: a DNS-1123 label of at most 63
// characters (packages/core/names), which tests/lib/db/previews-vocabulary.test.ts pins.
//
// WHAT IS NOT STORED. No secret, token, kubeconfig, log or build output, and no price: the cost is a
// REFERENCE to the cost record's line, never an amount typed into this row (a bare number is refused).
// The URL is a host name only (no scheme, user, password, port, path or query). References are opaque
// tokens. Reasons are one bounded line.
//
// ON DELETE. The project and the environment CASCADE: the history lives in the environment and goes
// with it, as deployments, upgrades and backups do. The CLUSTER is SET NULL with its name copied onto
// the row; the trigger ends a live preview as `cluster_removed`. The PULL REQUEST row (git_pull_requests,
// which goes with its installation) is SET NULL with provider, repository id, full name and number
// copied onto the row. Jobs are SET NULL.
//
// RETENTION. As long as the environment; there is no pruner. One row per preview's lifetime (a push
// updates the row, it does not add one), at most 5 live per project (R-28), so a busy project adds a
// few hundred rows a year. A pruner for ended rows can be added with a retention-register entry if that
// ever matters.
//
// TENANCY. `org_id` is derived from the project by derive_component_org_id and propagated when a
// project changes org; `previews_org_id_present` makes NULL unstorable. A bind trigger keeps the
// environment in the project (and not a production environment), the cluster in the project, and the
// pull request one of the org's, with the copied repository id, number and fork flag equal to it. Row
// security: org-bounded reads. The app role writes nothing; the preview executor writes on the service
// role.

import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
// Relative, not "@/": a value import the drizzle-kit and migrate tooling must resolve without path aliases.
import { ACTOR_KINDS, type ActorKind, EVENT_VIA, type EventVia } from "../../events/kinds";
import { gitProvider } from "./enums";
import { gitPullRequests } from "./git-app";
import { jobs } from "./jobs";
import { projectCluster } from "./project-components";
import { projectEnvironments } from "./project-environments";
import { projects } from "./projects";

// ── The vocabularies ─────────────────────────────────────────────────────────────────────────────

/**
 * A preview's state, in flow order. The first five are LIVE (they hold the preview's slot: one per
 * environment, repository and pull request, and they count towards the project's cap): asked for and
 * not yet started, being brought up, live at its URL, scaled to zero after idling (R-28), and being torn
 * down (its pull request closed or its time ran out). The rest are final: torn down, failed to come up,
 * or refused before anything was created (the cap, previews switched off, a fork).
 */
export const PREVIEW_STATES = [
	"requested",
	"provisioning",
	"live",
	"asleep",
	"expiring",
	"torn_down",
	"failed",
	"refused",
] as const;
/** One preview state. */
export type PreviewState = (typeof PREVIEW_STATES)[number];

/** The live states: the partial unique indexes allow one such row per slot. */
export const PREVIEW_LIVE_STATES = ["requested", "provisioning", "live", "asleep", "expiring"] as const satisfies readonly PreviewState[];

/** The final states. */
export const PREVIEW_FINAL_STATES = ["torn_down", "failed", "refused"] as const satisfies readonly PreviewState[];

/** The states in which the preview has come up: it has a URL and a deployed head. */
export const PREVIEW_UP_STATES = ["live", "asleep"] as const satisfies readonly PreviewState[];

/**
 * Why a preview ended, per final state. Torn down: its pull request closed (merged or not), its time ran
 * out, a person or agent asked, or its cluster was deleted. Failed (it never came up; a teardown that
 * fails stays `expiring` and is retried, so a namespace is never left behind a final row): the namespace
 * could not be provisioned, the build failed, or the deploy failed. Refused (nothing was created): the
 * project's cap of live previews was reached, previews are switched off, or the pull request comes from
 * a fork and the executor does not run it.
 */
export const PREVIEW_END_REASONS_BY_STATE = {
	torn_down: ["pull_request_closed", "expired", "requested", "cluster_removed"],
	failed: ["provision_failed", "build_failed", "deploy_failed"],
	refused: ["cap_reached", "previews_disabled", "fork_pull_request"],
} as const satisfies Record<(typeof PREVIEW_FINAL_STATES)[number], readonly string[]>;

/** Every end reason, in the order of the per-state lists. */
export const PREVIEW_END_REASONS = [
	...PREVIEW_END_REASONS_BY_STATE.torn_down,
	...PREVIEW_END_REASONS_BY_STATE.failed,
	...PREVIEW_END_REASONS_BY_STATE.refused,
] as const;
/** One end reason. */
export type PreviewEndReason = (typeof PREVIEW_END_REASONS)[number];

/** The final states that must say why in one line (`end_detail`), as the pull request comment does. */
const PREVIEW_EXPLAINED_STATES = ["failed", "refused"] as const satisfies readonly PreviewState[];

/** The states in which a teardown actor may be recorded: tearing down, torn down, or failed mid-way. */
const PREVIEW_TEARDOWN_STATES = ["expiring", "torn_down", "failed"] as const satisfies readonly PreviewState[];

/** The longest a preview lives (R-28): the hard cap on `expires_at`, counted from when it was opened. */
export const PREVIEW_MAX_LIFETIME_DAYS = 7;

/** The Kubernetes namespace rule (packages/core/names: NamespaceMaxLength, a DNS-1123 label). */
export const PREVIEW_NAMESPACE_MAX_LENGTH = 63;

// ── Patterns and CHECK helpers ───────────────────────────────────────────────────────────────────

/** The system and staff actor ids (lib/authz/system-actor.ts), pinned as the activity log pins them. */
const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000001";
const STAFF_ACTOR = "00000000-0000-0000-0000-000000000002";

/** An opaque id (a repository id, a cost line): never a URL or free text. */
const REF = "'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'";
/** A git commit id: 40 hex (SHA-1) or 64 hex (SHA-256 object format), lower-case. */
const COMMIT_SHA = "'^[0-9a-f]{40}([0-9a-f]{24})?$'";
/** A DNS-1123 label of at most 63 characters (the Kubernetes namespace rule). */
const DNS_LABEL = "'^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'";
/**
 * A host name: dot-separated DNS labels, lower-case, the last starting with a letter (so an IP literal
 * is refused). Nothing else: no scheme, `@`, `:`, `/`, `?` or whitespace can match, so a URL carrying a
 * user, a password, a port, a path or a query cannot be stored. Bounded to 253 characters by its CHECK
 * (Postgres caps a regex repetition count at 255, so the bound is not in the pattern).
 */
const HOST = "'^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'";
/** A repository's `owner/name` (GitLab groups nest: `group/sub/name`). */
const REPO_FULL_NAME = "'^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+$'";

/**
 * Renders a closed list as the body of a SQL `IN (…)`. The lists are this file's constants; each
 * member is re-checked here so nothing but a lower-case word can ever reach `sql.raw`.
 */
function inList(values: readonly string[]): string {
	for (const v of values) {
		if (!/^[a-z][a-z_]*$/.test(v)) throw new Error(`previews: ${v} is not a vocabulary word`);
	}
	return values.map((v) => `'${v}'`).join(", ");
}

/** A CHECK that `column` is NULL or one of `values`. */
function oneOf(name: string, column: string, values: readonly string[], nullable: boolean) {
	const body = `${column} IN (${inList(values)})`;
	return check(name, sql.raw(nullable ? `${column} IS NULL OR ${body}` : body));
}

/** A CHECK that a text column is NULL or one line of at most `max` characters. */
function oneLine(name: string, column: string, max: number) {
	return check(name, sql.raw(`${column} IS NULL OR (char_length(${column}) BETWEEN 1 AND ${max} AND ${column} !~ '[\\r\\n]')`));
}

/** A CHECK that, in the listed states, `condition` holds. */
function inStates(name: string, states: readonly string[], condition: string) {
	return check(name, sql.raw(`state NOT IN (${inList(states)}) OR (${condition})`));
}

/**
 * The actor checks STD-07 and the activity log share, for the actor columns named with `prefix`:
 * kind and surface from the closed lists, the system and staff ids pinned, the free-text columns
 * bounded. `nullable` for an actor set only once its step happened (kind, id and via set together).
 */
function actorChecks(prefix: string, nullable: boolean) {
	const kind = `${prefix}actor_kind`;
	const id = `${prefix}actor_id`;
	const via = `${prefix}via`;
	const name = `previews_${prefix}`;
	const checks = [
		oneOf(`${name}actor_kind`, kind, ACTOR_KINDS, nullable),
		oneOf(`${name}via`, via, EVENT_VIA, nullable),
		check(
			`${name}actor_kind_id`,
			sql.raw(
				`(${kind} IS DISTINCT FROM 'system' OR ${id} = '${SYSTEM_ACTOR}') AND (${kind} IS DISTINCT FROM 'staff' OR ${id} = '${STAFF_ACTOR}')`,
			),
		),
		check(`${name}client_len`, sql.raw(`char_length(${prefix}client) <= 200`)),
		check(`${name}credential_ref_len`, sql.raw(`char_length(${prefix}credential_ref) <= 200`)),
	];
	if (nullable) {
		checks.push(
			check(
				`${name}actor_set`,
				sql.raw(
					`(${kind} IS NULL) = (${id} IS NULL) AND (${kind} IS NULL) = (${via} IS NULL) AND (${kind} IS NOT NULL OR (${prefix}client IS NULL AND ${prefix}credential_ref IS NULL))`,
				),
			),
		);
	}
	return checks;
}

const ts = () => timestamp({ withTimezone: true }).defaultNow().notNull();
const at = () => timestamp({ withTimezone: true });

/** The database's "opened now, plus the longest a preview lives", for the time-to-live defaults. */
const MAX_LIFETIME_FROM_NOW = sql.raw(`(now() + interval '${PREVIEW_MAX_LIFETIME_DAYS} days')`);

/** The SQL predicate "the preview is live", for the partial indexes. */
const LIVE = `state IN (${inList(PREVIEW_LIVE_STATES)})`;

export const previews = pgTable(
	"previews",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		// The environment the preview derives from: its cluster hosts the preview, and its Deployments list
		// shows it under "Previews". Never a production environment (the bind trigger).
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// ── Where it runs ─────────────────────────────────────────────────────────────────────
		// Required on insert (the bind trigger); SET NULL when the cluster is deleted, which ends a live
		// preview. The name is copied so the history stays readable.
		cluster_id: uuid().references(() => projectCluster.id, { onDelete: "set null" }),
		cluster_name: text().notNull(),
		// The namespace on that cluster (the renderer's `<prefix>-<number>`). Unique per cluster among
		// live previews.
		namespace: text().notNull(),
		// ── What it previews ─────────────────────────────────────────────────────────────────
		// The pull request as the git loop follows it. Required on insert; SET NULL when the installation
		// and its rows go, with the identity below copied so the history stays readable.
		pull_request_id: uuid().references(() => gitPullRequests.id, { onDelete: "set null" }),
		git_provider: gitProvider().notNull(),
		// The host's repository id (git_installation_repos.provider_repo_id): stable across renames.
		provider_repo_id: text().notNull(),
		// `owner/name` when the preview was opened.
		repo_full_name: text().notNull(),
		pull_request_number: integer().notNull(),
		// The pull request's head branch (the delivery contract's Preview.Branch).
		head_branch: text().notNull(),
		// True when the head repository differs from the base. Secrets must never reach such a preview:
		// the row records the fact, the executor enforces it (and may refuse it: `fork_pull_request`).
		is_fork: boolean().notNull(),
		// Whether the preview got a database of its own, which only happens when the owner opted in (R-28).
		has_own_database: boolean().default(false).notNull(),
		// ── What runs ─────────────────────────────────────────────────────────────────────────
		// The head commit as last deployed, and when. Set together, on every deploy of a new head.
		head_sha: text(),
		last_deployed_at: at(),
		// The preview's URL as a host name (served over https). Set once, when it first comes up.
		url_host: text(),
		// The reference to the preview's line in the cost record (the namespace's allocation). Never an
		// amount: the cost is read from the record, and a bare number is refused. Set once.
		cost_line_ref: text(),
		// ── State and time to live ────────────────────────────────────────────────────────────
		state: text().$type<PreviewState>().default("requested").notNull(),
		live_at: at(),
		// When it was scaled to zero; set exactly while `asleep`.
		asleep_since: at(),
		// When the reaper tears it down. May move (an extension, recorded below), never past the hard cap.
		// Defaults to the hard cap.
		expires_at: at().default(MAX_LIFETIME_FROM_NOW).notNull(),
		// The hard cap: set when opened, at most PREVIEW_MAX_LIFETIME_DAYS later, immutable. The default is
		// computed by the database in the inserting transaction, so it equals `created_at` + 7 days exactly
		// and no writer's clock can push it past the CHECK.
		hard_expires_at: at().default(MAX_LIFETIME_FROM_NOW).notNull(),
		// Who last changed `expires_at`, and when. All NULL while it was never changed.
		ttl_extended_at: at(),
		ttl_extended_actor_kind: text().$type<ActorKind>(),
		ttl_extended_actor_id: uuid(),
		ttl_extended_via: text().$type<EventVia>(),
		ttl_extended_client: text(),
		ttl_extended_credential_ref: text(),
		// ── Who opened it (STD-07, DECISIONS A-32), as the deployment tables have them ─────────
		// `actor_id` is the ACCOUNTABLE person read by `actor_kind`: the pull request's author when a
		// member and the loop opened it for them, the person or the person an agent acts for, or the system
		// id for a preview the git loop opened by itself (`via = git`). No foreign key: the system and
		// staff ids are not profiles.
		actor_kind: text().$type<ActorKind>().notNull(),
		actor_id: uuid().notNull(),
		via: text().$type<EventVia>().notNull(),
		// The program that acted ("Claude Code", a token's name). Never a person's name.
		client: text(),
		// Which credential of its kind: a service token id, an OAuth client id. An id, never a secret.
		credential_ref: text(),
		// contract Command.ID when it was started through the contract.
		command_id: text(),
		// ── Jobs ────────────────────────────────────────────────────────────────────────────
		// The job that brought it up, and the job that tore it down. The job rows may be pruned; the
		// preview stays.
		provision_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		teardown_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		// ── How it ended ──────────────────────────────────────────────────────────────────────
		// Who tore it down: the system (the reaper, a closed pull request, a deleted cluster) or a person.
		teardown_actor_kind: text().$type<ActorKind>(),
		teardown_actor_id: uuid(),
		teardown_via: text().$type<EventVia>(),
		teardown_client: text(),
		teardown_credential_ref: text(),
		end_reason: text().$type<PreviewEndReason>(),
		// One line, as the pull request comment says it ("a sixth preview: this project allows 5").
		end_detail: text(),
		// Set exactly when the preview is final.
		ended_at: at(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("previews_org_id_present", sql`${t.org_id} IS NOT NULL`),
		oneOf("previews_state", "state", PREVIEW_STATES, false),
		oneOf("previews_end_reason", "end_reason", PREVIEW_END_REASONS, true),
		// Each final state takes only its own reasons, and the live states none.
		check(
			"previews_end_reason_fits_state",
			sql.raw(
				`end_reason IS NULL OR ` +
					PREVIEW_FINAL_STATES.map((s) => `(state = ${inList([s])} AND end_reason IN (${inList(PREVIEW_END_REASONS_BY_STATE[s])}))`).join(" OR "),
			),
		),
		// ended_at and end_reason are set exactly when the preview is final.
		check("previews_ended_when_final", sql.raw(`(state IN (${inList(PREVIEW_LIVE_STATES)})) = (ended_at IS NULL)`)),
		check("previews_end_reason_when_final", sql.raw(`(state IN (${inList(PREVIEW_LIVE_STATES)})) = (end_reason IS NULL)`)),
		check("previews_end_detail_when_final", sql.raw(`end_detail IS NULL OR state IN (${inList(PREVIEW_FINAL_STATES)})`)),
		inStates("previews_end_detail_required", PREVIEW_EXPLAINED_STATES, "end_detail IS NOT NULL"),
		oneLine("previews_end_detail", "end_detail", 300),
		// A preview that came up has its URL, its first-live time and a deployed head.
		inStates("previews_up_states", PREVIEW_UP_STATES, "url_host IS NOT NULL AND live_at IS NOT NULL AND head_sha IS NOT NULL"),
		check("previews_deployed_pair", sql`(${t.head_sha} IS NULL) = (${t.last_deployed_at} IS NULL)`),
		check("previews_asleep", sql`(${t.state} = 'asleep') = (${t.asleep_since} IS NOT NULL)`),
		// A refused preview created nothing.
		check(
			"previews_refused_created_nothing",
			sql`${t.state} <> 'refused' OR (${t.url_host} IS NULL AND ${t.live_at} IS NULL AND ${t.head_sha} IS NULL AND ${t.provision_job_id} IS NULL AND ${t.cost_line_ref} IS NULL)`,
		),
		// Time to live: within the hard cap, which is at most 7 days after opening (R-28).
		check("previews_expires_within_cap", sql`${t.expires_at} <= ${t.hard_expires_at}`),
		check(
			"previews_hard_cap",
			sql.raw(`hard_expires_at > created_at AND hard_expires_at <= created_at + interval '${PREVIEW_MAX_LIFETIME_DAYS} days'`),
		),
		check("previews_ttl_extended_pair", sql`(${t.ttl_extended_at} IS NULL) = (${t.ttl_extended_actor_kind} IS NULL)`),
		// Identity.
		check("previews_pull_request_number", sql`${t.pull_request_number} > 0`),
		check("previews_provider_repo_id", sql.raw(`provider_repo_id ~ ${REF}`)),
		check("previews_repo_full_name", sql.raw(`char_length(repo_full_name) <= 300 AND repo_full_name ~ ${REPO_FULL_NAME}`)),
		check("previews_head_branch", sql.raw(`char_length(head_branch) BETWEEN 1 AND 255 AND head_branch !~ '[[:space:][:cntrl:]]'`)),
		check("previews_head_sha", sql.raw(`head_sha IS NULL OR head_sha ~ ${COMMIT_SHA}`)),
		check("previews_cluster_name", sql.raw(`char_length(cluster_name) BETWEEN 1 AND 253 AND cluster_name !~ '[[:space:][:cntrl:]]'`)),
		// The namespace: a DNS-1123 label, and none the cluster or the BYO charts own.
		check("previews_namespace", sql.raw(`namespace ~ ${DNS_LABEL}`)),
		check("previews_namespace_not_reserved", sql.raw(`namespace !~ '^(kube-|byo-)' AND namespace NOT IN ('default', 'argocd')`)),
		// The URL as a host name, and the cost line as a reference, never an amount.
		check("previews_url_host", sql.raw(`url_host IS NULL OR (char_length(url_host) <= 253 AND url_host ~ ${HOST})`)),
		check("previews_cost_line_ref", sql.raw(`cost_line_ref IS NULL OR cost_line_ref ~ ${REF}`)),
		check("previews_cost_line_ref_not_amount", sql.raw(`cost_line_ref IS NULL OR cost_line_ref !~ '^[0-9]+([.,][0-9]+)?$'`)),
		// Actors.
		...actorChecks("", false),
		check("previews_command_id_len", sql`char_length(${t.command_id}) <= 200`),
		...actorChecks("ttl_extended_", true),
		...actorChecks("teardown_", true),
		inStates("previews_torn_down_by", ["torn_down"], "teardown_actor_kind IS NOT NULL"),
		check(
			"previews_teardown_states",
			sql.raw(`teardown_actor_kind IS NULL OR state IN (${inList(PREVIEW_TEARDOWN_STATES)})`),
		),
		// One live preview per (environment, repository, pull request).
		uniqueIndex("uq_previews_live_pull_request")
			.on(t.environment_id, t.git_provider, t.provider_repo_id, t.pull_request_number)
			.where(sql.raw(LIVE)),
		// One live preview per (environment, pull request number): the key its deployments carry
		// (deployments.environment_id, preview_pull_request), so that join names one preview. A project
		// watches one preview repository (project_preview_config), so this refuses nothing the index above
		// allows in practice.
		uniqueIndex("uq_previews_live_environment_number").on(t.environment_id, t.pull_request_number).where(sql.raw(LIVE)),
		// One live preview per namespace per cluster.
		uniqueIndex("uq_previews_live_namespace")
			.on(t.cluster_id, t.namespace)
			.where(sql.raw(`cluster_id IS NOT NULL AND ${LIVE}`)),
		// "This project's previews, newest first", keyset on (created_at, id). NULLS FIRST is what a bare
		// `ORDER BY … DESC` means; drizzle's `.desc()` alone emits NULLS LAST (#7539).
		index("idx_previews_project").on(t.project_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// "Previews expiring soon in this org", soonest first: the reaper's query.
		index("idx_previews_expiring").on(t.org_id, t.expires_at, t.id).where(sql.raw(LIVE)),
		// "Previews on this cluster", newest first.
		index("idx_previews_cluster").on(t.cluster_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// A pull request's previews (the PR comment, and the SET NULL when the pull request row goes).
		index("idx_previews_pull_request").on(t.pull_request_id),
	],
);

export type Preview = typeof previews.$inferSelect;
export type NewPreview = typeof previews.$inferInsert;
