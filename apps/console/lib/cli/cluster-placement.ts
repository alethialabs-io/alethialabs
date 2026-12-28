// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a project cluster lives, as `alethia cluster list` and `alethia cluster get` report it: its
// OWN environment and its OWN region, as the console's Clusters page reads them
// (lib/rpc/procedures/clusters.ts). The CLI routes used to join the project's default environment
// and read the project's region, so a cluster of a non-default environment, or one placed in another
// region, reported somewhere it is not.

import { and, eq, isNull, or, sql } from "drizzle-orm";
import { projectCluster, projectEnvironments, projects } from "@/lib/db/schema";

/**
 * The join condition from `project_cluster` (joined to `projects`) to the environment the cluster
 * belongs to: its own `environment_id`, or, only for a cluster with none, the project's default
 * environment. At most one row matches either way (ids are unique, and
 * `project_environments_one_default` allows one default per project), so a left join on it never
 * duplicates a cluster.
 */
export const clusterEnvironmentJoin = or(
	eq(projectEnvironments.id, projectCluster.environment_id),
	and(
		isNull(projectCluster.environment_id),
		eq(projectEnvironments.project_id, projects.id),
		eq(projectEnvironments.is_default, true),
	),
);

/** The cluster's region: its own placement, else the project's (NULL inherits, as the schema says). */
export const clusterRegion = sql<string>`coalesce(${projectCluster.region}, ${projects.region})`;
