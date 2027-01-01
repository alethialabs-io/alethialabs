// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Project environments (M1). A project is an *app* that owns N environments, each an
// independently-provisionable deployment target. The environment's `name` feeds the
// OpenTofu/S3 state key (projectName-<name>-region/tofu.tfstate) — backfilled
// from the project's old `environment_stage` so the state path is byte-identical — and
// `status` carries the per-environment provisioning lifecycle (moved off projects.status).
// Exactly one row per project is the `is_default` representative used by single-value
// surfaces (the CLI wire, the project "Env"/status columns, the project-detail header).
// That is ENFORCED, not merely intended (#4127), and it takes two halves: the partial unique
// index below gives at-most-one, and `project_environments_one_default_check` in
// programmables.sql — a DEFERRABLE INITIALLY DEFERRED constraint trigger, because the create
// and cascade-delete paths are only consistent at COMMIT — gives at-least-one. So a project
// that HAS environments always has a default, and `find(is_default)` needs no fallback.
// A project with NO environments is a separate question this pair deliberately leaves open;
// the readers treat it as its own reported outcome, never as a guess.

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	boolean,
	check,
	index,
	integer,
	numeric,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import { profiles } from "./accounts";
import {
	environmentLifecycle,
	environmentStage,
	placementMode,
	projectStatus,
} from "./enums";
import { jobs } from "./jobs";
import { projectFabrics } from "./project-fabrics";
import { projects } from "./projects";

/** The release rule's closed set (GP-D2-05). Order is strictest first. */
export const RELEASE_RULES = ["person", "on_push"] as const;
/** One stored release rule. */
export type ReleaseRule = (typeof RELEASE_RULES)[number];

export const projectEnvironments = pgTable(
	"project_environments",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		// Coarse tenancy scope (RLS blast wall); community org_id = user_id via trigger.
		user_id: uuid().notNull(),
		org_id: uuid(),
		// Slug feeding the tofu state path + the URL (C2). Backfilled = the old stage value.
		name: text().notNull(),
		// Drives provider template defaults (dev/staging/prod knobs); distinct from `name`.
		stage: environmentStage().default("development").notNull(),
		// Per-environment provisioning lifecycle (was projects.status).
		status: projectStatus().default("DRAFT").notNull(),
		// Exactly one default per project — the representative env for single-value surfaces.
		is_default: boolean().default(false).notNull(),
		// NULL inherits projects.region.
		region: text(),
		// --- Placement: where this delivery Environment RUNS (decoupled env-model, #836) ---------
		// The Fabric (infra unit) this env is placed onto. Nullable during the transition — the
		// programmables.sql backfill creates a 1:1 Fabric per existing env and sets this; the app
		// always sets it going forward. ON DELETE SET NULL (a Fabric outlives its placements).
		fabric_id: uuid().references(() => projectFabrics.id, {
			onDelete: "set null",
		}),
		// How the env is placed on its Fabric. Default `dedicated` = the legacy env=cluster
		// behaviour (env owns its Fabric 1:1), so existing rows keep byte-identical semantics.
		placement_mode: placementMode().default("dedicated").notNull(),
		// The k8s namespace this env's workloads deploy into (the ArgoCD Application destination
		// namespace) — for `namespace`/`vcluster` placements on a shared Fabric. NULL → derived
		// from the env name at provision time. Ignored for `dedicated` (owns the whole Fabric).
		namespace: text(),
		// --- Lifecycle: persistent env vs ephemeral "sandbox" (inert seam, no reaper yet) --------
		// `persistent` = a normal long-lived environment; `ephemeral` = a disposable, TTL'd one.
		// The reaper (a drift-style reconciler) + UI build on these later; nothing reads them yet.
		lifecycle: environmentLifecycle().default("persistent").notNull(),
		// When an ephemeral environment should be auto-torn-down. NULL for persistent (and until set).
		expires_at: timestamp({ withTimezone: true }),
		// Optional projected-cost ceiling for an ephemeral environment (halt/alert when exceeded).
		cost_cap: numeric({ precision: 12, scale: 2 }),
		// --- Day-2 governance (Phase 2) ---------------------------------------------------------
		// Opt-in: on detected cloud drift, auto-queue a DEPLOY of the last-deployed design to restore
		// state. Production is always approval-gated regardless of this flag (see maybeAutoHeal).
		auto_heal: boolean().default(false).notNull(),
		last_auto_heal_at: timestamp({ withTimezone: true }),
		// Consecutive auto-heal deploy failures; drives backoff + the circuit breaker.
		auto_heal_failures: integer().default(0).notNull(),
		// --- Bring-your-own chart admission (#6541) ---------------------------------------------
		// Opt-in: put every BYO namespace of this environment in admission `enforce` (Pod Security
		// baseline + the BYO admission policy's Deny binding). Off, a namespace keeps the mode the
		// runner chose from its charts' history, so `warn` where a chart already ran. Off for every
		// environment that existed before it. Rides the snapshot as `byo_admission.enforce`; the
		// runner relabels the namespaces, and turning it off returns the ones it moved to `warn`.
		byo_admission_enforce: boolean().default(false).notNull(),
		// --- Ephemeral reaper bookkeeping (bounded retry + backoff + give-up) --------------------
		// Consecutive DESTROY re-enqueue attempts by the ephemeral reaper for this expired env; drives
		// the exponential backoff and the give-up cap. Reset to 0 on a fresh successful DEPLOY.
		reap_attempts: integer().default(0).notNull(),
		// When the reaper last enqueued a DESTROY for this expired env — the backoff clock. NULL = the
		// reaper has never reaped it (→ no backoff, immediate first teardown).
		last_reap_at: timestamp({ withTimezone: true }),
		// Set once the reaper hits MAX_REAP_ATTEMPTS and stops re-enqueuing: the env drops out of the
		// reapable set permanently (needs manual intervention) until a fresh successful DEPLOY clears it.
		reap_gave_up_at: timestamp({ withTimezone: true }),
		// Fingerprint of the config_snapshot last SUCCESSFULLY deployed (set by finalizeDeployment).
		// Powers the predecessor-healthy gate, the soak timer, and config-vs-desired divergence.
		deployed_config_hash: text(),
		last_deployed_at: timestamp({ withTimezone: true }),
		// --- Release (#6927): Alethia stopped managing this environment, destroyed nothing -------
		// Set together with status RELEASED, in the same guarded transition. The Activity entry the
		// release writes is the record of WHY (reason, bundle digest, resource count); these two say
		// when and by whom on the row itself, so the environment list can read "Released by … on …"
		// without a join into the audit log. NULL for every environment that was never released.
		released_at: timestamp({ withTimezone: true }),
		// The person who released it, or who approved an agent's release. SET NULL on erasure: the
		// Activity entry keeps the actor, and an erased account must not be pinned here.
		released_by: uuid().references(() => profiles.id, { onDelete: "set null" }),
		// --- The OpenTofu engine (IAC-P2c, #9062; docs/design/iac-engine-selection.md §3) -------
		// The owner's explicit OpenTofu version for this environment. NULL means no pin, and the
		// runner's resolver decides from the module's code, then the catalog default. Never
		// back-filled: `projects.iac_version` was requested and never honoured, so it is not a pin.
		engine_pin: text(),
		// The ratchet: the newest OpenTofu version that has written this environment's state. It only
		// ever rises (lib/iac-engine/ratchet.ts, IAC-P2f), and the resolver never runs an older engine
		// against this environment, because OpenTofu does not promise that a downgrade can read the
		// state a newer release wrote. NULL means never applied, or applied before any engine was
		// recorded (that state was written by 1.9.0, so any engine the resolver picks is newer).
		engine_last_applied: text(),
		// The state-writing job whose recorded engine set `engine_last_applied`: the evidence behind
		// the hold. SET NULL when the job is deleted; the version stays.
		engine_last_applied_job_id: uuid().references((): AnyPgColumn => jobs.id, {
			onDelete: "set null",
		}),
		// --- The release rule (GP-D2-05): who must approve a new version of the app here --------
		// `person` = one single-use approval for each new version; `on_push` = a built image and its
		// environment variables ship with no person. NULL = never set: the environment follows its
		// STAGE's default (production → person, every other stage → on_push), read by
		// `releaseRuleFor` (lib/approvals/release-rule.ts). The default is not a column DEFAULT
		// because it depends on `stage`: a constant default would hand a new production environment
		// `on_push`, and a stored value would not follow an environment whose stage later changes.
		// Changing it is an owner's console request through an approval; no agent or token may.
		// Whatever it says, a change to cloud resources or cost always waits for a person.
		release_rule: text({ enum: RELEASE_RULES }),
		// Who set it, and when — NULL while the stage default applies. SET NULL on erasure: the
		// Activity entry (`environment.release_rule_changed`) keeps the actor and the approval.
		release_rule_set_by: uuid().references(() => profiles.id, { onDelete: "set null" }),
		release_rule_set_at: timestamp({ withTimezone: true }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		unique("project_environments_project_id_name_key").on(t.project_id, t.name),
		// At most one default environment per project (partial unique).
		uniqueIndex("project_environments_one_default")
			.on(t.project_id)
			.where(sql`${t.is_default} = true`),
		index("idx_project_environments_project").on(t.project_id),
		// One exact OpenTofu version (`1.13.11`, `1.14.0-beta1`). No bounded repeat in the pattern,
		// so it does not reach Postgres's lazily validated repeat cap.
		check(
			"project_environments_engine_pin_version",
			sql`engine_pin IS NULL OR engine_pin ~ '^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?$'`,
		),
		check(
			"project_environments_engine_last_applied_version",
			sql`engine_last_applied IS NULL OR engine_last_applied ~ '^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?$'`,
		),
		// The release rule's closed set. A value outside it cannot be stored; the reader still
		// treats one it does not know as `person`, for a row written by a newer release.
		check(
			"project_environments_release_rule_value",
			sql`release_rule IS NULL OR release_rule IN ('person', 'on_push')`,
		),
		// An explicit rule always says when it was set, and the stage default never claims a time.
		// `set_by` is not paired: erasing the person who set it nulls that column alone.
		check(
			"project_environments_release_rule_set_at",
			sql`(release_rule IS NULL) = (release_rule_set_at IS NULL)`,
		),
		check(
			"project_environments_release_rule_set_by",
			sql`release_rule IS NOT NULL OR release_rule_set_by IS NULL`,
		),
	],
);


export type ProjectEnvironment = typeof projectEnvironments.$inferSelect;
export type NewProjectEnvironment = typeof projectEnvironments.$inferInsert;
