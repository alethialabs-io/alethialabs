"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "MARK AS DESTROYED" — A PERSON'S RULING ON A CLUSTER FOUND DELETED OUTSIDE ALETHIA (#6736).
//
// When a drift scan or probe shows an environment's cluster gone, Alethia says so and changes
// nothing (lib/clusters/missing.ts). The user has three ways out: redeploy (the existing deploy),
// tear down (the existing environment destroy), or — when the cluster is gone for good — record it
// as destroyed. This is the third. It:
//
//   · takes the SAME permission the environment destroy takes (`project:destroy`);
//   · re-derives the observation HERE, from the same readings every surface uses, and refuses unless
//     it is still `missing` — a card painted an hour ago is not evidence, and a redeploy since then
//     may have recreated the cluster;
//   · moves the environment to DESTROYED through the env-status CAS (`markDestroyed`, only off a
//     settled environment — never one with a job in flight) and, in the same transaction, records its
//     components (#9466): the cluster rows and everything that ran INSIDE the cluster (add-ons, and a
//     compute-only cloud's in-cluster databases, caches and queues) DESTROYED, as a successful
//     DESTROY's writeback does (lib/jobs/finalize-deployment.ts); a cloud-MANAGED database, cache or
//     queue, and a BYO IaC module, FAILED with a message that it may still exist — the evidence is
//     about the cluster, and a managed service can outlive it (lib/clusters/mark-destroyed-components.ts);
//   · touches NOTHING in the cloud and queues no job. What may still exist there is the user's to
//     check, and the confirmation dialog says so;
//   · deletes nothing: jobs, drift scans, probes, the design and the activity log all stay;
//   · records an activity-log row naming the actor and the evidence it was decided on.

import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { resolveEnvironmentDestroyed } from "@/lib/alerts/job-failure";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { emitActionEvent } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeDeferred } from "@/lib/authz/guard";
import { environmentLabel, readEnvironmentObservation } from "@/lib/clusters/missing";
import { missingEvidence } from "@/lib/clusters/observed-state";
import {
	BYO_MODULE_MAY_STILL_EXIST,
	dataServicesRunInCluster,
	MANAGED_MAY_STILL_EXIST,
	PRESENT_COMPONENT_STATUSES,
} from "@/lib/clusters/mark-destroyed-components";
import { getServiceDb, withActorScope } from "@/lib/db";
import { transitionEnv } from "@/lib/db/env-status";
import {
	cloudIdentities,
	projectAddons,
	projectCaches,
	projectCluster,
	projectDatabases,
	projectEnvironments,
	projectIacSources,
	projectQueues,
	projects,
} from "@/lib/db/schema";
import type { CloudProvider, ComponentStatus } from "@/lib/db/schema/enums";
import { sentence } from "@/i18n/sentences";

/** The activity-log action a "Mark as destroyed" records. */
const MARK_DESTROYED_ACTION = "mark_destroyed";

// Not exported: a "use server" module may export only async functions.

/** The refusal when the cluster is no longer observed missing. */
const NOT_MISSING_REFUSAL =
	"Not marked: Alethia's latest check no longer shows this cluster missing. Reload to see its current state.";

/** The refusal when the environment has a job in flight (its runner will record the outcome). */
const IN_FLIGHT_REFUSAL =
	"Not marked: a job is running on this environment. Wait for it to finish, then check again.";

/** A table of an environment's data services: each row ran in the cluster or as a managed service. */
type DataServiceTable = typeof projectDatabases | typeof projectCaches | typeof projectQueues;

/** The project's cloud account, and its cloud — which decides where its data services ran. */
interface ProjectCloud {
	identityId: string | null;
	provider: CloudProvider | null;
}

/**
 * Reads the project's cloud account and its provider. Through the service client, keyed on the
 * actor's org: the action has already authorized the project, and the account may be another member's
 * personal one, which the actor's RLS scope cannot see — reading it as "unknown" would record an
 * in-cluster database as possibly still existing. Only the provider is read.
 */
async function readProjectCloud(orgId: string, projectId: string): Promise<ProjectCloud> {
	const [row] = await getServiceDb()
		.select({ identityId: projects.cloud_identity_id, provider: cloudIdentities.provider })
		.from(projects)
		.leftJoin(cloudIdentities, eq(cloudIdentities.id, projects.cloud_identity_id))
		.where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
		.limit(1);
	return { identityId: row?.identityId ?? null, provider: row?.provider ?? null };
}

const markDestroyedInput = z.object({ projectId: z.string().uuid(), environmentId: z.string().uuid() });

/** Records a missing cluster's environment as destroyed, without a cloud call (see the file header). */
async function markDestroyed(projectId: string, environmentId: string): Promise<{ environmentId: string }> {
	const actor = await authorizeDeferred("destroy", { type: "project", id: projectId });

	// Re-derived server-side, inside the actor's org; an environment of another project is not found.
	const observed = await readEnvironmentObservation(actor.orgId, environmentId);
	if (!observed || observed.projectId !== projectId) {
		throw new ActionRefusal("not-found", sentence("environmentNotFound"));
	}
	if (observed.observation.kind !== "missing") throw new ActionRefusal("conflict", NOT_MISSING_REFUSAL);
	const evidence = missingEvidence(observed.observation);
	const cloud = await readProjectCloud(actor.orgId, projectId);
	const inCluster = dataServicesRunInCluster(cloud.provider);

	await withActorScope(actor, async (tx) => {
		// Silent: a refusal is answered to the person who clicked, as a conflict, not paged as one.
		const moved = await transitionEnv(tx, environmentId, "markDestroyed", null, {
			orgId: actor.orgId,
			projectId,
			silent: true,
		});
		if (!moved) throw new ActionRefusal("conflict", IN_FLIGHT_REFUSAL);
		const now = new Date();
		await tx
			.update(projectEnvironments)
			.set({ last_deployed_at: null, deployed_config_hash: null, updated_at: now })
			.where(eq(projectEnvironments.id, environmentId));
		await tx
			.update(projectCluster)
			.set({ status: "DESTROYED", updated_at: now })
			.where(and(eq(projectCluster.project_id, projectId), eq(projectCluster.environment_id, environmentId)));
		// Add-ons are ArgoCD Applications in the cluster: they went with it.
		await tx
			.update(projectAddons)
			.set({ status: "DESTROYED", updated_at: now })
			.where(and(eq(projectAddons.project_id, projectId), eq(projectAddons.environment_id, environmentId)));

		// Databases, caches and queues: on a compute-only cloud the ones placed on the project's own
		// account ran in the cluster and are recorded DESTROYED; whatever still claims to exist after
		// that is a managed service (or one on another account), recorded FAILED with why.
		/** One data-service table's rows of this environment. */
		const inEnv = (table: DataServiceTable) =>
			and(eq(table.project_id, projectId), eq(table.environment_id, environmentId));
		/** Its rows that ran in the cluster: placed on the project's own account (or inheriting it). */
		const ranInCluster = (table: DataServiceTable) =>
			and(
				inEnv(table),
				cloud.identityId
					? or(isNull(table.cloud_identity_id), eq(table.cloud_identity_id, cloud.identityId))
					: isNull(table.cloud_identity_id),
			);
		/** Its rows that still claim to exist. */
		const stillPresent = (table: DataServiceTable) =>
			and(inEnv(table), inArray(table.status, [...PRESENT_COMPONENT_STATUSES]));
		const destroyed: { status: ComponentStatus; updated_at: Date } = { status: "DESTROYED", updated_at: now };
		const flagged: { status: ComponentStatus; status_message: string; updated_at: Date } = {
			status: "FAILED",
			status_message: MANAGED_MAY_STILL_EXIST,
			updated_at: now,
		};
		if (inCluster) {
			await tx.update(projectDatabases).set(destroyed).where(ranInCluster(projectDatabases));
			await tx.update(projectCaches).set(destroyed).where(ranInCluster(projectCaches));
			await tx.update(projectQueues).set(destroyed).where(ranInCluster(projectQueues));
		}
		await tx.update(projectDatabases).set(flagged).where(stillPresent(projectDatabases));
		await tx.update(projectCaches).set(flagged).where(stillPresent(projectCaches));
		await tx.update(projectQueues).set(flagged).where(stillPresent(projectQueues));

		// A BYO IaC module is cloud resources, not the cluster: flagged, never recorded destroyed. Its
		// deployed commit is kept, so detaching it stays blocked while what it created may exist.
		// Keyed on the environment's Fabric, as every BYO read and the DESTROY finalizer are.
		const [placed] = await tx
			.select({ fabricId: projectEnvironments.fabric_id })
			.from(projectEnvironments)
			.where(eq(projectEnvironments.id, environmentId))
			.limit(1);
		if (placed?.fabricId) {
			await tx
				.update(projectIacSources)
				.set({ status: "FAILED", status_message: BYO_MODULE_MAY_STILL_EXIST, updated_at: now })
				.where(
					and(
						eq(projectIacSources.project_id, projectId),
						eq(projectIacSources.fabric_id, placed.fabricId),
						inArray(projectIacSources.status, [...PRESENT_COMPONENT_STATUSES]),
					),
				);
		}
	});

	recordActivity(
		actor,
		MARK_DESTROYED_ACTION,
		{ type: "environment", id: environmentId },
		{
			resourceName: environmentLabel(observed),
			reason: `Recorded as destroyed without a cloud call. Evidence: ${evidence}`,
		},
	);
	// The authz half of the record: an org's "Sensitive action allowed" rule sees this as the destroy
	// permission it was decided on.
	emitActionEvent(actor, "destroy", { type: "project", id: projectId }, true);
	// DESTROYED: "Cluster missing", "Auto-teardown gave up" and every other condition of it resolve.
	resolveEnvironmentDestroyed(actor.orgId, environmentId);
	return { environmentId };
}

/**
 * Records an environment whose cluster Alethia observes missing as DESTROYED — the environment, its
 * cluster rows and what ran inside the cluster; a managed service is flagged as possibly still
 * existing — with no cloud call and no job. Refused unless the cluster is still observed
 * missing, and while a job runs on the environment.
 */
export async function markEnvironmentDestroyedAction(raw: z.input<typeof markDestroyedInput>) {
	return defineAction({
		input: markDestroyedInput,
		run: ({ input }) => markDestroyed(input.projectId, input.environmentId),
	})(raw);
}
