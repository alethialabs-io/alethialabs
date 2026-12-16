// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT "MARK AS DESTROYED" MAY SAY ABOUT AN ENVIRONMENT'S COMPONENTS (#9466).
//
// "Mark as destroyed" (app/server/actions/missing-cluster.ts) is a person's ruling that a cluster
// deleted OUTSIDE Alethia is gone for good. The only evidence behind it is about the CLUSTER. So what
// it may record about the environment's other component rows depends on where each one ran:
//
//   · INSIDE the cluster — the marketplace add-ons (ArgoCD Applications), and on a compute-only cloud
//     the databases, caches and queues too (lib/cloud-providers/hetzner-services.ts charts them as
//     in-cluster releases: CloudNativePG, Valkey, RabbitMQ). They went with the cluster, so they are
//     recorded DESTROYED, exactly as a successful DESTROY records them (lib/jobs/finalize-deployment.ts).
//   · OUTSIDE it — a cloud-MANAGED database, cache or queue (RDS / Aurora, Cloud SQL, Azure Database,
//     ElastiCache, Memorystore, SQS, …), and a BYO IaC module, which is arbitrary cloud resources. A
//     managed service can outlive a cluster that was deleted by hand, and keep billing. Nothing here
//     looked, so it is NOT recorded DESTROYED. It is not left ACTIVE either — "live" under a DESTROYED
//     environment is the I8 violation #9466 is about. It is moved to FAILED, the one component_status
//     that already means "needs a person", with a message saying what was not checked and how to
//     resolve it. The canvas (lib/canvas/node-status.ts resolveNodeStatus) shows a FAILED node with
//     its message ahead of every other state.
//
// Unknown is treated as managed: an unreadable cloud account, or a row placed on a cloud account other
// than the project's (`cloud_identity_id`), is never recorded as gone.

import type { CloudProvider, ComponentStatus } from "@/lib/db/schema/enums";

/**
 * The clouds whose databases, caches and queues run INSIDE the cluster rather than as a managed cloud
 * service. Hetzner is compute-only: `buildConfigSnapshot` (app/server/actions/projects.ts) charts every
 * data service of a Hetzner project as an in-cluster release via `hetznerDataServicesToAddOns`. Every
 * other cloud provisions them as managed services through its template, which outlive the cluster.
 */
const IN_CLUSTER_DATA_SERVICE_PROVIDERS: ReadonlySet<CloudProvider> = new Set<CloudProvider>(["hetzner"]);

/**
 * Whether a project on `provider` runs its databases, caches and queues inside the cluster. `null` (the
 * cloud account could not be read) is answered `false`: a service nobody can place is treated as one
 * that may still exist.
 */
export function dataServicesRunInCluster(provider: CloudProvider | null): boolean {
	return provider !== null && IN_CLUSTER_DATA_SERVICE_PROVIDERS.has(provider);
}

/**
 * The component statuses that claim something exists or is changing in the cloud. A managed row in
 * one of these is moved to FAILED: not DESTROYED (nobody checked), not ACTIVE (I8). PENDING (never
 * deployed), DESTROYED and an existing FAILED (which already asks for a person, with its own message)
 * are left as they are.
 */
export const PRESENT_COMPONENT_STATUSES: readonly ComponentStatus[] = ["ACTIVE", "CREATING", "UPDATING", "DESTROYING"];

/** The message on a managed database, cache or queue after "Mark as destroyed". */
export const MANAGED_MAY_STILL_EXIST =
	"Not checked: the environment was marked as destroyed after its cluster was deleted outside Alethia. This is a managed cloud service, which can outlive the cluster, so it may still exist and bill in your cloud account. Check it there and remove it, or deploy the environment again to bring it back under management.";

/** The message on a BYO IaC module after "Mark as destroyed". */
export const BYO_MODULE_MAY_STILL_EXIST =
	"Not checked: the environment was marked as destroyed after its cluster was deleted outside Alethia. Resources this module created outside the cluster may still exist and bill in your cloud account. Check them there, or deploy the environment again to bring them back under management.";
