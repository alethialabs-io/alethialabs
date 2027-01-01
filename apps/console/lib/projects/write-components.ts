// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE design write path: one environment's component rows reconciled to a design, IN PLACE (#10694).
//
// Until #10694 a save deleted every component row of the environment and inserted the design again, so
// every component got a new id on every save. Everything keyed on a component id lost it: a deployment's
// `service_id` and a backup's database and cluster references were set to NULL, a cluster's kubeconfig
// mints were deleted with it, and nothing could show one component's history.
//
// IDENTITY. A component is matched to its stored row by the key the table is already unique on within
// one (project, environment): `name` for every array kind, (`repo_url`, `scan_path`) for a source repo,
// and the environment itself for the four singletons (network, cluster, dns, repositories). No design
// surface carries a component id, so the key is the identity.
//
// RENAME. No surface can say "this service used to be called X" today: the canvas's node id is
// `${kind}-${name}`, the MCP patch and the CLI file are keyed by name. A rename is therefore an
// EXPLICIT signal — `renames` below — applied as an UPDATE of the name on the same row before the
// reconcile, so the row keeps its id, its dependants and its exposure. A name that simply disappears
// while another appears is a removal and an addition; this module never guesses a rename.
//
// VALUES. Each row is written with INSERT … ON CONFLICT (key) DO UPDATE SET <col> = EXCLUDED.<col> for
// every column except the row's identity (`id`, `project_id`, `environment_id`), its tenant (`org_id`,
// derived by the database) and `created_at`. EXCLUDED is the row the INSERT would have stored,
// defaults included, so after a save every column holds exactly what the old delete-and-reinsert wrote:
// a value the design cleared goes back to its default, an output column (status, endpoint, outputs) is
// reset as before and refilled by the next deploy. `updated_at` is now() on every save, as before;
// `created_at` is kept from the row's first insert (it used to be reset on every save). Rows are
// written in design order, one statement per table, so the stored order is the design's, as before.
//
// CONCURRENCY. A write takes a transaction-scoped advisory lock on its environment before it reads, so
// two writes of one environment serialize and the later one reconciles against what the earlier left.
//
// DELETE. Only the rows whose key the design no longer holds are deleted, after the upsert, so their
// dependants behave as the foreign keys say (SET NULL for deployments and backups, CASCADE for the
// children). The normalized children of a kept row (cluster_admins, topic_subscriptions,
// service_bindings) are rewritten under the SAME parent id.

import "server-only";

import { type AnyColumn, type SQL, and, eq, getTableColumns, inArray, notInArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { CreateProjectInput } from "@/app/server/actions/projects";
import type { Tx } from "@/lib/db";
import {
	clusterAdmins,
	projectCaches,
	projectCluster,
	projectContainerRegistries,
	projectDatabases,
	projectDns,
	projectEnvironments,
	projectHelmRegistries,
	projectNetwork,
	projectNosqlTables,
	projectQueues,
	projectRepositories,
	projectSecrets,
	projectServices,
	projectSourceRepos,
	projectStorageBuckets,
	projectTopics,
	serviceBindings,
	topicSubscriptions,
} from "@/lib/db/schema";
import { insertServiceBindings } from "@/lib/db/service-bindings-sync";
import { type DesignComponentRow, designRowsOf } from "@/lib/design-history/rows";
import { carriedServiceExposure, exposureByName } from "@/lib/projects/service-exposure";
import { type EnvComponentRows, envScope, readEnvComponents } from "@/lib/queries/project-components-read";
import { helmRegistryProviderConfigSchema } from "@/lib/validations/project-form.schema";
import type { DesignRename, NamedDesignKind } from "@/types/jsonb.types";

/** What a component write may carry besides the design. */
export interface WriteComponentsOptions {
	/** Components renamed by this write: each keeps its row, and so its id, under its new name. */
	renames?: readonly DesignRename[];
}

/** The environment's component rows before and after a write, for the structural diff. */
export interface ComponentWriteResult {
	before: DesignComponentRow[];
	after: DesignComponentRow[];
}

/** A rename that would take a name another component of the same kind already holds. */
export class DesignRenameConflictError extends Error {
	/** Names the kind and both names; none of them is secret. */
	constructor(
		readonly kind: NamedDesignKind,
		readonly from: string,
		readonly to: string,
	) {
		super(`Cannot rename ${kind} "${from}" to "${to}": a component of that kind is already called "${to}".`);
		this.name = "DesignRenameConflictError";
	}
}

/** The columns an upsert never overwrites: the row's identity, its derived tenant, and its first insert. */
const KEPT_ON_UPDATE: ReadonlySet<string> = new Set(["id", "project_id", "environment_id", "org_id", "created_at"]);

/**
 * The SET list of an upsert: every column of `table` except {@link KEPT_ON_UPDATE}, taken from EXCLUDED —
 * the row the INSERT would have stored, its column defaults included. Column names come from the schema,
 * never from input.
 */
function overwriteFromExcluded(table: PgTable): Record<string, SQL> {
	const set: Record<string, SQL> = {};
	for (const [key, column] of Object.entries(getTableColumns(table))) {
		if (KEPT_ON_UPDATE.has(key)) continue;
		set[key] = sql.raw(`excluded."${column.name}"`);
	}
	return set;
}

/** The stored rows of one named kind, from an environment read. */
function storedNamesOf(rows: EnvComponentRows, kind: NamedDesignKind): string[] {
	switch (kind) {
		case "databases":
			return rows.databases.map((r) => r.name);
		case "caches":
			return rows.caches.map((r) => r.name);
		case "queues":
			return rows.queues.map((r) => r.name);
		case "topics":
			return rows.topics.map((r) => r.name);
		case "nosql_tables":
			return rows.nosqlTables.map((r) => r.name);
		case "secrets":
			return rows.secrets.map((r) => r.name);
		case "storage_buckets":
			return rows.storageBuckets.map((r) => r.name);
		case "container_registries":
			return rows.containerRegistries.map((r) => r.name);
		case "helm_registries":
			return rows.helmRegistries.map((r) => r.name);
		case "services":
			return rows.services.map((r) => r.name);
	}
}

/** Renames one stored component of `kind` in one environment: the row, and so its id, stays. */
async function renameRow(
	tx: Tx,
	kind: NamedDesignKind,
	projectId: string,
	environmentId: string,
	from: string,
	to: string,
): Promise<void> {
	const rename = { name: to, updated_at: new Date() };
	switch (kind) {
		case "databases":
			await tx.update(projectDatabases).set(rename).where(and(envScope(projectDatabases, projectId, environmentId), eq(projectDatabases.name, from)));
			return;
		case "caches":
			await tx.update(projectCaches).set(rename).where(and(envScope(projectCaches, projectId, environmentId), eq(projectCaches.name, from)));
			return;
		case "queues":
			await tx.update(projectQueues).set(rename).where(and(envScope(projectQueues, projectId, environmentId), eq(projectQueues.name, from)));
			return;
		case "topics":
			await tx.update(projectTopics).set(rename).where(and(envScope(projectTopics, projectId, environmentId), eq(projectTopics.name, from)));
			return;
		case "nosql_tables":
			await tx.update(projectNosqlTables).set(rename).where(and(envScope(projectNosqlTables, projectId, environmentId), eq(projectNosqlTables.name, from)));
			return;
		case "secrets":
			await tx.update(projectSecrets).set(rename).where(and(envScope(projectSecrets, projectId, environmentId), eq(projectSecrets.name, from)));
			return;
		case "storage_buckets":
			await tx.update(projectStorageBuckets).set(rename).where(and(envScope(projectStorageBuckets, projectId, environmentId), eq(projectStorageBuckets.name, from)));
			return;
		case "container_registries":
			await tx
				.update(projectContainerRegistries)
				.set(rename)
				.where(and(envScope(projectContainerRegistries, projectId, environmentId), eq(projectContainerRegistries.name, from)));
			return;
		case "helm_registries":
			await tx.update(projectHelmRegistries).set(rename).where(and(envScope(projectHelmRegistries, projectId, environmentId), eq(projectHelmRegistries.name, from)));
			return;
		case "services":
			await tx.update(projectServices).set(rename).where(and(envScope(projectServices, projectId, environmentId), eq(projectServices.name, from)));
			return;
	}
}

/**
 * Applies `renames` to the stored rows before the reconcile. A rename whose old name is gone and whose new
 * name is stored was already applied (a retried write) and is skipped; one whose new name another stored
 * component holds is refused ({@link DesignRenameConflictError}) before anything is written.
 */
async function applyRenames(
	tx: Tx,
	projectId: string,
	environmentId: string,
	stored: EnvComponentRows,
	renames: readonly DesignRename[],
): Promise<void> {
	const pending: DesignRename[] = [];
	for (const r of renames) {
		if (r.from === r.to) continue;
		const names = storedNamesOf(stored, r.kind);
		if (!names.includes(r.from)) continue;
		if (names.includes(r.to)) throw new DesignRenameConflictError(r.kind, r.from, r.to);
		pending.push(r);
	}
	for (const r of pending) await renameRow(tx, r.kind, projectId, environmentId, r.from, r.to);
}

/** The stored services' names after `renames`, for the exposure carry (a renamed service keeps its own). */
function servicesAfterRenames(stored: EnvComponentRows, renames: readonly DesignRename[]) {
	const renamed = new Map(renames.filter((r) => r.kind === "services").map((r) => [r.from, r.to]));
	return stored.services.map((s) => ({ name: renamed.get(s.name) ?? s.name, public: s.public, hostname: s.hostname }));
}

/**
 * The rows of one table in one environment that a write did not keep: its environment's rows whose id
 * is not in `keptIds` (all of them when it kept none). Each delete names its table literally, so the
 * component-write census (tests/lib/management-mode/write-path-census.test.ts) can see it.
 */
function notKept(
	table: { id: AnyColumn; project_id: AnyColumn; environment_id: AnyColumn },
	projectId: string,
	environmentId: string,
	keptIds: readonly { id: string }[],
): SQL | undefined {
	const ids = keptIds.map((r) => r.id);
	return and(envScope(table, projectId, environmentId), ids.length ? notInArray(table.id, ids) : undefined);
}

/**
 * Reconciles one (project, environment)'s component rows to `data` and answers the rows before and
 * after, for the structural diff (lib/design-history/diff.ts). The single source of the per-table
 * design→column mapping, shared by createProject / updateProjectDesign / reconcileEnvironmentComponents /
 * duplicateEnvironment so environment scoping stays consistent across all of them. On an environment
 * with no rows (a create) every row is an insert. Runs in the caller's transaction.
 *
 * `public` and `hostname` of a service the input leaves them unset on keep what the SAME row held
 * (carriedServiceExposure, #10856), a renamed service included; a new service is private.
 */
export async function writeComponents(
	tx: Tx,
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
	opts?: WriteComponentsOptions,
): Promise<ComponentWriteResult> {
	const renames = opts?.renames ?? [];
	// Two writes of ONE environment run one after the other: the second waits here until the first
	// commits, then reads what it left. Without it, each would delete the rows it did not keep while the
	// other's inserts were still invisible to it, and the result would depend on timing. Taken first,
	// before any read or write, and held to commit (transaction-scoped), so it cannot deadlock with itself.
	await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`design-write:${environmentId}`}, 0))`);
	const stored = await readEnvComponents(tx, projectId, environmentId);
	const before = designRowsOf(stored);
	await applyRenames(tx, projectId, environmentId, stored, renames);
	const priorExposure = exposureByName(servicesAfterRenames(stored, renames));

	const base = { project_id: projectId, environment_id: environmentId };
	const singletonKey = <T extends typeof projectNetwork | typeof projectCluster | typeof projectDns | typeof projectRepositories>(t: T) => [
		t.project_id,
		t.environment_id,
	];
	const namedKey = <
		T extends
			| typeof projectDatabases
			| typeof projectCaches
			| typeof projectQueues
			| typeof projectTopics
			| typeof projectNosqlTables
			| typeof projectSecrets
			| typeof projectStorageBuckets
			| typeof projectContainerRegistries
			| typeof projectHelmRegistries
			| typeof projectServices,
	>(
		t: T,
	) => [t.project_id, t.environment_id, t.name];

	await tx
		.insert(projectNetwork)
		.values({ ...base, ...data.network })
		.onConflictDoUpdate({ target: singletonKey(projectNetwork), set: overwriteFromExcluded(projectNetwork) });

	// The cluster belongs to a FABRIC, not an environment, so its row must carry `fabric_id` from
	// the moment it is written. Nothing else sets it at runtime: the only filler was a
	// migration-time backfill in programmables.sql, which cannot reach a project created after it
	// ran. A null here does not read as a null — it reads as the entire isolation ladder being
	// unreachable, because `namespace`/`vcluster` envs own no cluster row and resolve ONLY by
	// Fabric (lib/queries/cluster-for-env.ts). See the same fix in lib/cli/project-components.ts.
	const [envRow] = await tx
		.select({
			fabric_id: projectEnvironments.fabric_id,
			placement_mode: projectEnvironments.placement_mode,
		})
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, environmentId))
		.limit(1);
	const clusterBase =
		envRow?.placement_mode === "dedicated" && envRow.fabric_id
		? { ...base, fabric_id: envRow.fabric_id }
		: base;

	// Dual-write the cluster's admins: the row keeps its cluster_admins JSONB (rollback net, dropped
	// in a follow-up) AND each admin is normalized into cluster_admins (username + text[] groups + FK).
	// The admins of the kept cluster row are rewritten under the same cluster id.
	const [cluster] = await tx
		.insert(projectCluster)
		.values({ ...clusterBase, ...data.cluster })
		.onConflictDoUpdate({ target: singletonKey(projectCluster), set: overwriteFromExcluded(projectCluster) })
		.returning({ id: projectCluster.id });
	if (cluster) {
		await tx.delete(clusterAdmins).where(eq(clusterAdmins.cluster_id, cluster.id));
		if (data.cluster?.cluster_admins?.length) {
			await tx.insert(clusterAdmins).values(
				data.cluster.cluster_admins.map((a, i) => ({
					cluster_id: cluster.id,
					username: a.username,
					groups: a.groups,
					ordinal: i,
				})),
			);
		}
	}
	await tx
		.insert(projectDns)
		.values({ ...base, ...data.dns })
		.onConflictDoUpdate({ target: singletonKey(projectDns), set: overwriteFromExcluded(projectDns) });
	await tx
		.insert(projectRepositories)
		.values({ ...base, ...data.repositories })
		.onConflictDoUpdate({ target: singletonKey(projectRepositories), set: overwriteFromExcluded(projectRepositories) });

	const sourceRepoIds = data.source_repos?.length
		? await tx
				.insert(projectSourceRepos)
				.values(data.source_repos.map((r) => ({ ...base, ...r })))
				.onConflictDoUpdate({
					target: [projectSourceRepos.project_id, projectSourceRepos.environment_id, projectSourceRepos.repo_url, projectSourceRepos.scan_path],
					set: overwriteFromExcluded(projectSourceRepos),
				})
				.returning({ id: projectSourceRepos.id })
		: [];
	await tx.delete(projectSourceRepos).where(notKept(projectSourceRepos, projectId, environmentId, sourceRepoIds));

	const databaseIds = data.databases?.length
		? await tx
				.insert(projectDatabases)
				.values(data.databases.map((db) => ({ ...base, ...db })))
				.onConflictDoUpdate({ target: namedKey(projectDatabases), set: overwriteFromExcluded(projectDatabases) })
				.returning({ id: projectDatabases.id })
		: [];
	await tx.delete(projectDatabases).where(notKept(projectDatabases, projectId, environmentId, databaseIds));

	const cacheIds = data.caches?.length
		? await tx
				.insert(projectCaches)
				.values(data.caches.map((c) => ({ ...base, ...c })))
				.onConflictDoUpdate({ target: namedKey(projectCaches), set: overwriteFromExcluded(projectCaches) })
				.returning({ id: projectCaches.id })
		: [];
	await tx.delete(projectCaches).where(notKept(projectCaches, projectId, environmentId, cacheIds));

	const queueIds = data.queues?.length
		? await tx
				.insert(projectQueues)
				.values(data.queues.map((q) => ({ ...base, ...q })))
				.onConflictDoUpdate({ target: namedKey(projectQueues), set: overwriteFromExcluded(projectQueues) })
				.returning({ id: projectQueues.id })
		: [];
	await tx.delete(projectQueues).where(notKept(projectQueues, projectId, environmentId, queueIds));

	// Dual-write: the topic row still carries `subscriptions` JSONB (the rollback net, dropped in a
	// follow-up), AND each subscription is normalized into topic_subscriptions (enum protocol + FK).
	// `ordinal` preserves author order so the config-snapshot array stays byte-identical.
	const topicRows = data.topics?.length
		? await tx
				.insert(projectTopics)
				.values(data.topics.map((t) => ({ ...base, ...t })))
				.onConflictDoUpdate({ target: namedKey(projectTopics), set: overwriteFromExcluded(projectTopics) })
				.returning({ id: projectTopics.id, name: projectTopics.name })
		: [];
	await tx.delete(projectTopics).where(notKept(projectTopics, projectId, environmentId, topicRows));
	if (topicRows.length) {
		await tx.delete(topicSubscriptions).where(inArray(topicSubscriptions.topic_id, topicRows.map((r) => r.id)));
		const topicIdByName = new Map(topicRows.map((r) => [r.name, r.id]));
		const subRows = (data.topics ?? []).flatMap((t) => {
			const topicId = topicIdByName.get(t.name);
			if (!topicId) return [];
			return (t.subscriptions ?? []).map((s, i) => ({
				topic_id: topicId,
				protocol: s.protocol,
				endpoint: s.endpoint,
				ordinal: i,
			}));
		});
		if (subRows.length) await tx.insert(topicSubscriptions).values(subRows);
	}

	const nosqlIds = data.nosql_tables?.length
		? await tx
				.insert(projectNosqlTables)
				.values(data.nosql_tables.map((n) => ({ ...base, ...n })))
				.onConflictDoUpdate({ target: namedKey(projectNosqlTables), set: overwriteFromExcluded(projectNosqlTables) })
				.returning({ id: projectNosqlTables.id })
		: [];
	await tx.delete(projectNosqlTables).where(notKept(projectNosqlTables, projectId, environmentId, nosqlIds));

	const secretIds = data.secrets?.length
		? await tx
				.insert(projectSecrets)
				.values(data.secrets.map((s) => ({ ...base, ...s })))
				.onConflictDoUpdate({ target: namedKey(projectSecrets), set: overwriteFromExcluded(projectSecrets) })
				.returning({ id: projectSecrets.id })
		: [];
	await tx.delete(projectSecrets).where(notKept(projectSecrets, projectId, environmentId, secretIds));

	const bucketIds = data.storage_buckets?.length
		? await tx
				.insert(projectStorageBuckets)
				.values(data.storage_buckets.map((b) => ({ ...base, ...b })))
				.onConflictDoUpdate({ target: namedKey(projectStorageBuckets), set: overwriteFromExcluded(projectStorageBuckets) })
				.returning({ id: projectStorageBuckets.id })
		: [];
	await tx.delete(projectStorageBuckets).where(notKept(projectStorageBuckets, projectId, environmentId, bucketIds));

	const registryIds = data.container_registries?.length
		? await tx
				.insert(projectContainerRegistries)
				.values(data.container_registries.map((r) => ({ ...base, ...r })))
				.onConflictDoUpdate({ target: namedKey(projectContainerRegistries), set: overwriteFromExcluded(projectContainerRegistries) })
				.returning({ id: projectContainerRegistries.id })
		: [];
	await tx.delete(projectContainerRegistries).where(notKept(projectContainerRegistries, projectId, environmentId, registryIds));

	const helmIds = data.helm_registries?.length
		? await tx
				.insert(projectHelmRegistries)
				.values(
					data.helm_registries.map((r) => ({
						...base,
						...r,
						// Re-validate provider_config at the write seam, not only in the inspector. This action
						// is a public entry point and provider_config is spread whole into config_snapshot, so a
						// crafted request could otherwise persist an unknown/secret knob. `.strip()` drops any
						// key the catalog never declared (a secret-flagged one included) and fails closed on a
						// malformed host/URL that would break the seeded repo-cred prefix-match.
						provider_config:
							r.provider_config == null
								? r.provider_config
								: helmRegistryProviderConfigSchema.parse(r.provider_config),
					})),
				)
				.onConflictDoUpdate({ target: namedKey(projectHelmRegistries), set: overwriteFromExcluded(projectHelmRegistries) })
				.returning({ id: projectHelmRegistries.id })
		: [];
	await tx.delete(projectHelmRegistries).where(notKept(projectHelmRegistries, projectId, environmentId, helmIds));

	// Each binding is normalized into service_bindings (+ its injections), keyed by service name
	// (unique per env). The parent `bindings` JSONB was dropped in the contract phase (#1426), so
	// strip the form-only `bindings` field from the row insert — the child write below owns it. A kept
	// service's bindings are rewritten under the same service id.
	const serviceRows = data.services?.length
		? await tx
				.insert(projectServices)
				.values(
					data.services.map(({ bindings: _bindings, ...s }) => ({
						...base,
						...s,
						...carriedServiceExposure(s, priorExposure),
					})),
				)
				.onConflictDoUpdate({ target: namedKey(projectServices), set: overwriteFromExcluded(projectServices) })
				.returning({ id: projectServices.id, name: projectServices.name })
		: [];
	await tx.delete(projectServices).where(notKept(projectServices, projectId, environmentId, serviceRows));
	if (serviceRows.length) {
		await tx.delete(serviceBindings).where(inArray(serviceBindings.service_id, serviceRows.map((r) => r.id)));
		const svcIdByName = new Map(serviceRows.map((r) => [r.name, r.id]));
		for (const s of data.services ?? []) {
			const serviceId = svcIdByName.get(s.name);
			if (serviceId && s.bindings?.length) {
				await insertServiceBindings(tx, { service_id: serviceId }, s.bindings);
			}
		}
	}

	const after = designRowsOf(await readEnvComponents(tx, projectId, environmentId));
	return { before, after };
}
