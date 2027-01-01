// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One environment's component rows as the Design history compares them (#10694): each row with its
// design key, its stable id, the name it is known by, and its fields with its normalized children
// attached (a cluster's admins, a topic's subscriptions, a service's bindings) — so a change to a child
// reads as a change to the component that owns it. Pure: the rows come from readEnvComponents.

import type { EnvComponentRows } from "@/lib/queries/project-components-read";
import type { DesignKind } from "@/types/jsonb.types";

/** One stored component, as the structural diff reads it. */
export interface DesignComponentRow {
	kind: DesignKind;
	/** The row's id: the component's identity across saves. */
	id: string;
	/** The name it is known by; null for a singleton. A source repo is named by its URL and path. */
	name: string | null;
	/** The row's columns, plus its normalized children under their design names. */
	fields: object;
}

/** The name of a source repo: its URL, and its scan path when it has one. */
export function sourceRepoName(repo: { repo_url: string; scan_path: string }): string {
	return repo.scan_path ? `${repo.repo_url}#${repo.scan_path}` : repo.repo_url;
}

/** Rows of one named kind, in stored order. */
function named(kind: DesignKind, rows: ReadonlyArray<{ id: string; name: string }>): DesignComponentRow[] {
	return rows.map((r) => ({ kind, id: r.id, name: r.name, fields: r }));
}

/**
 * Every component row of an environment read, in the design's key order. Singletons that are absent
 * are left out (an environment that has none has nothing to compare).
 */
export function designRowsOf(c: EnvComponentRows): DesignComponentRow[] {
	const rows: DesignComponentRow[] = [];
	if (c.network) rows.push({ kind: "network", id: c.network.id, name: null, fields: c.network });
	if (c.cluster) rows.push({ kind: "cluster", id: c.cluster.id, name: null, fields: { ...c.cluster, cluster_admins: c.clusterAdmins } });
	if (c.dns) rows.push({ kind: "dns", id: c.dns.id, name: null, fields: c.dns });
	if (c.repositories) rows.push({ kind: "repositories", id: c.repositories.id, name: null, fields: c.repositories });
	rows.push(...c.sourceRepos.map((r) => ({ kind: "source_repos" as const, id: r.id, name: sourceRepoName(r), fields: r })));
	rows.push(...named("databases", c.databases));
	rows.push(...named("caches", c.caches));
	rows.push(...named("queues", c.queues));
	rows.push(...c.topics.map((t) => ({ kind: "topics" as const, id: t.id, name: t.name, fields: { ...t, subscriptions: c.topicSubs.get(t.id) ?? [] } })));
	rows.push(...named("nosql_tables", c.nosqlTables));
	rows.push(...named("secrets", c.secrets));
	rows.push(...named("storage_buckets", c.storageBuckets));
	rows.push(...named("container_registries", c.containerRegistries));
	rows.push(...named("helm_registries", c.helmRegistries));
	rows.push(...c.services.map((s) => ({ kind: "services" as const, id: s.id, name: s.name, fields: { ...s, bindings: c.serviceBindings.get(s.id) ?? [] } })));
	return rows;
}
