// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { eq } from "drizzle-orm";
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
	topicSubscriptions,
} from "@/lib/db/schema";
import { insertServiceBindings } from "@/lib/db/service-bindings-sync";
import { carriedServiceExposure, type ServiceExposure } from "@/lib/projects/service-exposure";
import { helmRegistryProviderConfigSchema } from "@/lib/validations/project-form.schema";

/** Inserts a form's component rows for one (project, environment). The single source of the
 * per-table form→column mapping, shared by createProject / updateProjectDesign /
 * duplicateEnvironment so environment scoping stays consistent across all three. `priorExposure`
 * is the exposure of the services a save just deleted (clearComponents); a service the input
 * leaves it unset on keeps it by name (carriedServiceExposure). A create passes none. */
export async function writeComponents(
	tx: Tx,
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
	priorExposure?: ReadonlyMap<string, ServiceExposure>,
) {
	const base = { project_id: projectId, environment_id: environmentId };
	await tx.insert(projectNetwork).values({ ...base, ...data.network });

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
	const [insertedCluster] = await tx
		.insert(projectCluster)
		.values({ ...clusterBase, ...data.cluster })
		.returning({ id: projectCluster.id });
	if (insertedCluster && data.cluster?.cluster_admins?.length) {
		await tx.insert(clusterAdmins).values(
			data.cluster.cluster_admins.map((a, i) => ({
				cluster_id: insertedCluster.id,
				username: a.username,
				groups: a.groups,
				ordinal: i,
			})),
		);
	}
	await tx.insert(projectDns).values({ ...base, ...data.dns });
	await tx
		.insert(projectRepositories)
		.values({ ...base, ...data.repositories });
	if (data.source_repos?.length)
		await tx
			.insert(projectSourceRepos)
			.values(data.source_repos.map((r) => ({ ...base, ...r })));
	if (data.databases?.length)
		await tx
			.insert(projectDatabases)
			.values(data.databases.map((db) => ({ ...base, ...db })));
	if (data.caches?.length)
		await tx
			.insert(projectCaches)
			.values(data.caches.map((c) => ({ ...base, ...c })));
	if (data.queues?.length)
		await tx
			.insert(projectQueues)
			.values(data.queues.map((q) => ({ ...base, ...q })));
	if (data.topics?.length) {
		// Dual-write: the topic row still carries `subscriptions` JSONB (the rollback net, dropped in a
		// follow-up), AND each subscription is normalized into topic_subscriptions (enum protocol + FK).
		// `ordinal` preserves author order so the config-snapshot array stays byte-identical.
		const insertedTopics = await tx
			.insert(projectTopics)
			.values(data.topics.map((t) => ({ ...base, ...t })))
			.returning({ id: projectTopics.id, name: projectTopics.name });
		const topicIdByName = new Map(insertedTopics.map((r) => [r.name, r.id]));
		const subRows = data.topics.flatMap((t) => {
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
	if (data.nosql_tables?.length)
		await tx
			.insert(projectNosqlTables)
			.values(data.nosql_tables.map((n) => ({ ...base, ...n })));
	if (data.secrets?.length)
		await tx
			.insert(projectSecrets)
			.values(data.secrets.map((s) => ({ ...base, ...s })));
	if (data.storage_buckets?.length)
		await tx
			.insert(projectStorageBuckets)
			.values(data.storage_buckets.map((b) => ({ ...base, ...b })));
	if (data.container_registries?.length)
		await tx
			.insert(projectContainerRegistries)
			.values(data.container_registries.map((r) => ({ ...base, ...r })));
	if (data.helm_registries?.length)
		await tx.insert(projectHelmRegistries).values(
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
		);
	if (data.services?.length) {
		// Each binding is normalized into service_bindings (+ its injections), keyed by service name
		// (unique per env). The parent `bindings` JSONB was dropped in the contract phase (#1426), so
		// strip the form-only `bindings` field from the row insert — the child write below owns it.
		const insertedServices = await tx
			.insert(projectServices)
			.values(
				data.services.map(({ bindings: _bindings, ...s }) => ({
					...base,
					...s,
					...carriedServiceExposure(s, priorExposure),
				})),
			)
			.returning({ id: projectServices.id, name: projectServices.name });
		const svcIdByName = new Map(insertedServices.map((r) => [r.name, r.id]));
		for (const s of data.services) {
			const serviceId = svcIdByName.get(s.name);
			if (serviceId && s.bindings?.length) {
				await insertServiceBindings(tx, { service_id: serviceId }, s.bindings);
			}
		}
	}
}
