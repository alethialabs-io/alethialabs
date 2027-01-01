// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Secret environment variables (GP-D1-07, #10684): for each service, which environment variables
// are read from the cloud's secret store, where in that store, and when and by whom the value was last
// written.
//
//  service_secret_env — one row per (environment, service, variable): the store, the REFERENCE (the
//                       store path, computed by the database), the store's own version id of the
//                       value last written, when it was first set and last rotated, who declared the
//                       variable and who last wrote its value.
//
// THE VALUE IS NEVER HERE. No column holds a secret value, a hash of one, a length, a prefix or anything
// else derived from it. A hash is a stronger leak than it looks: most hand-typed secrets are short
// enough to guess offline against a hash. "Changed since" is answered by `version`, the id the STORE
// assigns to each value it keeps: AWS Secrets Manager's VersionId, Azure Key Vault's secret version,
// Vault's version number. It is chosen by the store and is not computed from the value, so it tells
// a reader only that a write happened. The value goes from the browser through the write-only server
// action to the customer's store, and nowhere on our side (PR 2 of #10684).
//
// THE REFERENCE CANNOT BE WRITTEN. `ref` is a generated column: the database computes it from the row's
// own store, environment, service and variable name. It therefore always lies under this
// environment's prefix, and never under another environment's, another service's or another
// organization's, whatever a writer sends. A pasted value cannot become a ref.
//   aws_secrets_manager, vault   alethia/<environment id>/<md5(service name)>/<VARIABLE>
//   azure_key_vault              alethia-<environment id, no hyphens>-<md5(service name)>-<md5(VARIABLE)>
// The service name goes in as its md5 because a design's service name is free text (nodeNameSchema).
// md5 here is not a secret hash: it is a fixed-width path token, so the same service has the same
// token in SQL, Go and TypeScript, and each service gets its own prefix. That prefix is what its
// identity is allowed to read (least privilege, PR 2). Key Vault names allow only letters, digits
// and hyphens, compare case-insensitively, and are at most 127 characters, so the variable name is
// tokenised there as well (106 characters in all).
//
// KEYED BY NAME, NOT BY ROW. The key is (environment, service name, variable name). There is no
// foreign key to project_services.id, so today's save, which deletes and re-inserts every service row,
// cascades nothing here. The upsert write path that replaces it (#10694, stable ids) keeps the rows
// too. A service that a save removes or renames leaves its rows behind, and PR 2's reconcile deletes
// them; the renderer reads only the rows whose service is in the design.
//
// HISTORY. The database keeps the identity columns immutable (programmables.sql, "Secret environment
// variables"). The times are stamped by the database, not by the writer: `first_set_at` when a version
// first arrives, and `rotated_at` on every later change of version. A version never goes back to NULL.
// A change of version must record who wrote it.
//
// TENANCY. `org_id` is derived from the project by derive_component_org_id and propagated when a
// project changes org, and `service_secret_env_org_id_present` makes NULL unstorable. A bind trigger
// keeps the environment in the project and requires the service to exist in that environment when the
// row is inserted. Row security is org-bounded for reads AND writes. The app role may write, because
// the executor IS the console: the write-only action runs there. "The app role may write" does not mean
// "any member may write". Declaring a variable is a design edit, under `project:edit`. Setting or
// rotating a value needs `project:deploy`, because the running pod picks it up at the next sync,
// without a plan and without an approval. PR 2's server action enforces that before it touches the
// store or this table.
//
// ON DELETE. The project and the environment CASCADE. The values in the customer's store are not
// deleted by us: the store keeps them under its own deletion and recovery rules.

import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
// Relative, not "@/": a value import the drizzle-kit and migrate tooling must resolve without path aliases.
import { ACTOR_KINDS, type ActorKind, EVENT_VIA, type EventVia } from "../../events/kinds";
import { projectEnvironments } from "./project-environments";
import { projects } from "./projects";

// ── The vocabularies ─────────────────────────────────────────────────────────────────────────────

/**
 * The stores a secret environment variable's value can live in. AWS Secrets Manager and Azure Key
 * Vault are the clouds' own; `vault` is the per-project Vault that Hetzner uses (the service ledger's
 * "Vault per project"). Whether a store is built on a given cloud is the renderer's decision (PR 2),
 * not this table's.
 */
export const SECRET_ENV_STORES = ["aws_secrets_manager", "azure_key_vault", "vault"] as const;
/** One store. */
export type SecretEnvStore = (typeof SECRET_ENV_STORES)[number];

/** The environment-variable grammar (the design contract's envNameSchema), and its length bound. */
export const SECRET_ENV_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]*$";
export const SECRET_ENV_NAME_MAX_LENGTH = 255;

/** A store's version id: opaque, assigned by the store (a UUID, 32 hex digits, or an integer). */
export const SECRET_ENV_VERSION_PATTERN = "^[A-Za-z0-9-]{1,64}$";

/** The longest service name stored (a Kubernetes object name's bound); the design allows free text. */
export const SECRET_ENV_SERVICE_NAME_MAX_LENGTH = 253;

/** The system and staff actor ids (lib/authz/system-actor.ts), pinned as the activity log pins them. */
const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000001";
const STAFF_ACTOR = "00000000-0000-0000-0000-000000000002";

/**
 * The reference, as the database computes it. Exported so the tests and PR 2's renderer state the
 * same rule. Builtins only (md5, replace, a uuid cast), so the expression is immutable and can back a
 * generated column.
 */
export const SECRET_ENV_REF_SQL =
	"CASE store" +
	" WHEN 'azure_key_vault' THEN 'alethia-' || replace(environment_id::text, '-', '') || '-' || md5(service_name) || '-' || md5(env_name)" +
	" ELSE 'alethia/' || environment_id::text || '/' || md5(service_name) || '/' || env_name END";

// ── CHECK helpers ────────────────────────────────────────────────────────────────────────────────

/**
 * Renders a closed list as the body of a SQL `IN (…)`. Each member is re-checked so nothing but a
 * lower-case word can reach `sql.raw`.
 */
function inList(values: readonly string[]): string {
	for (const v of values) {
		if (!/^[a-z][a-z_]*$/.test(v)) throw new Error(`service_secret_env: ${v} is not a vocabulary word`);
	}
	return values.map((v) => `'${v}'`).join(", ");
}

/** A CHECK that `column` is NULL (when `nullable`) or one of `values`. */
function oneOf(name: string, column: string, values: readonly string[], nullable: boolean) {
	const body = `${column} IN (${inList(values)})`;
	return check(name, sql.raw(nullable ? `${column} IS NULL OR ${body}` : body));
}

/**
 * The actor checks the activity log and the deployment tables share, for the actor columns named with
 * `prefix`: kind and surface from the closed lists, the system and staff ids pinned, the free-text
 * columns bounded. `nullable` for an actor recorded only once its step happened.
 */
function actorChecks(prefix: string, nullable: boolean) {
	const kind = `${prefix}actor_kind`;
	const id = `${prefix}actor_id`;
	const via = `${prefix}via`;
	const name = `service_secret_env_${prefix}`;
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

export const serviceSecretEnv = pgTable(
	"service_secret_env",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// The service's name in the design (project_services.name in the same environment). By name, not
		// by id: see KEYED BY NAME above.
		service_name: text().notNull(),
		// The variable's name in the pod.
		env_name: text().notNull(),
		store: text().$type<SecretEnvStore>().notNull(),
		// The store path, computed by the database (SECRET_ENV_REF_SQL). Never written by anyone.
		ref: text()
			.generatedAlwaysAs(sql.raw(SECRET_ENV_REF_SQL))
			.notNull(),
		// The store's version id of the value last written; NULL while the variable is declared but no
		// value was ever set. Opaque and chosen by the store: never derived from the value.
		version: text(),
		// Stamped by the database: when the first version arrived, and when the version last changed after
		// that (NULL until a second write).
		first_set_at: at(),
		rotated_at: at(),
		// Who declared the variable (STD-07, DECISIONS A-32), as the deployment tables record an actor.
		actor_kind: text().$type<ActorKind>().notNull(),
		actor_id: uuid().notNull(),
		via: text().$type<EventVia>().notNull(),
		client: text(),
		credential_ref: text(),
		// Who last wrote the value. Set together with every change of `version`.
		set_actor_kind: text().$type<ActorKind>(),
		set_actor_id: uuid(),
		set_via: text().$type<EventVia>(),
		set_client: text(),
		set_credential_ref: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("service_secret_env_org_id_present", sql`${t.org_id} IS NOT NULL`),
		oneOf("service_secret_env_store", "store", SECRET_ENV_STORES, false),
		check(
			"service_secret_env_env_name",
			sql.raw(`char_length(env_name) BETWEEN 1 AND ${SECRET_ENV_NAME_MAX_LENGTH} AND env_name ~ '${SECRET_ENV_NAME_PATTERN}'`),
		),
		check(
			"service_secret_env_service_name",
			sql.raw(
				`char_length(service_name) BETWEEN 1 AND ${SECRET_ENV_SERVICE_NAME_MAX_LENGTH} AND service_name !~ '[[:cntrl:]]'`,
			),
		),
		check("service_secret_env_version", sql.raw(`version IS NULL OR version ~ '${SECRET_ENV_VERSION_PATTERN}'`)),
		// A value was set exactly when there is a version, a first-set time and a writer.
		check(
			"service_secret_env_set_together",
			sql`(${t.version} IS NULL) = (${t.first_set_at} IS NULL) AND (${t.version} IS NULL) = (${t.set_actor_kind} IS NULL)`,
		),
		check(
			"service_secret_env_rotated_after_first",
			sql`${t.rotated_at} IS NULL OR (${t.first_set_at} IS NOT NULL AND ${t.rotated_at} >= ${t.first_set_at})`,
		),
		...actorChecks("", false),
		...actorChecks("set_", true),
		// One row per variable per service per environment.
		uniqueIndex("uq_service_secret_env_variable").on(t.environment_id, t.service_name, t.env_name),
		// "This project's secret variables": the design read and the project delete.
		index("idx_service_secret_env_project").on(t.project_id, t.environment_id),
	],
);

export type ServiceSecretEnv = typeof serviceSecretEnv.$inferSelect;
export type NewServiceSecretEnv = typeof serviceSecretEnv.$inferInsert;
