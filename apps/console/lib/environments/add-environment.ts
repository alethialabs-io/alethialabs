// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Adding an environment to a project, with placement: the one write behind `alethia project env add`
// (POST /api/cli/projects/:id/environments) and the MCP `create_environment` tool. It writes records
// only — the environment row, placed on a Fabric — and never the cloud: the environment is DRAFT until
// it is planned and deployed.
//
// The caller has already resolved the project in the actor's organization and authorized `edit` on it
// (`resolveCliProjectAuthorized`). Everything a caller can fix comes back as a refusal with a reason,
// not as a throw.

import "server-only";
import { and, desc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { recordActivity } from "@/lib/authz/activity";
import type { Actor } from "@/lib/authz/types";
import { toEnvironmentWire } from "@/lib/cli/project-reads";
import { getServiceDb } from "@/lib/db";
import { projectEnvironments, projectFabrics } from "@/lib/db/schema";
import { claimPlacementNamespace } from "@/lib/projects/placement-namespace-claim";
import type { addEnvironmentBody } from "@/lib/validations/cli-request-bodies";
import { effectivePlacementNamespace } from "@/lib/validations/placement-namespace";

/** What an added environment is, already parsed and normalized by `addEnvironmentBody`. */
export type AddEnvironmentInput = z.output<typeof addEnvironmentBody>;

/** An environment as `alethia project env` and `create_environment` answer it. */
export type EnvironmentWire = ReturnType<typeof toEnvironmentWire>;

/** Why an environment was not added. */
export type AddEnvironmentRefusal =
	/** The named Fabric is not one of this project's. */
	| "fabric_not_found"
	/** A shared placement, and the project has no Fabric to place it onto. */
	| "no_fabric"
	/** The namespace is reserved, or another placement on the Fabric resolves to it (#6551). */
	| "namespace_taken"
	/** The project already has an environment of that name. */
	| "name_taken";

/** The outcome of an add: the environment, or a refusal the caller can act on. */
export type AddEnvironmentOutcome =
	| { ok: true; environment: EnvironmentWire }
	| { ok: false; reason: AddEnvironmentRefusal; message: string };

/** The Postgres code of a unique violation: `(project_id, name)` is unique. */
const UNIQUE_VIOLATION = "23505";

/** True when `err` is a unique violation, as postgres-js reports one. */
function isUniqueViolation(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === UNIQUE_VIOLATION;
}

/** A Fabric in this project, by name. `(project_id, name)` is unique, so at most one. */
async function findFabricByName(
	db: ReturnType<typeof getServiceDb>,
	projectId: string,
	name: string,
): Promise<string | null> {
	const [row] = await db
		.select({ id: projectFabrics.id })
		.from(projectFabrics)
		.where(and(eq(projectFabrics.project_id, projectId), eq(projectFabrics.name, name)))
		.limit(1);
	return row?.id ?? null;
}

/**
 * The Fabric a shared placement lands on when the caller names none.
 *
 * `project_fabrics` has NO `is_default` column — the default Fabric is the one the project's DEFAULT
 * ENVIRONMENT is placed on, which is also the Fabric that owns a cluster. Falls back to the project's
 * earliest Fabric if the default env somehow carries no `fabric_id`.
 */
async function findDefaultFabric(db: ReturnType<typeof getServiceDb>, projectId: string): Promise<string | null> {
	const [defaultEnv] = await db
		.select({ fabric_id: projectEnvironments.fabric_id })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, projectId))
		.orderBy(desc(projectEnvironments.is_default), projectEnvironments.created_at)
		.limit(1);
	if (defaultEnv?.fabric_id) return defaultEnv.fabric_id;

	const [earliest] = await db
		.select({ id: projectFabrics.id })
		.from(projectFabrics)
		.where(eq(projectFabrics.project_id, projectId))
		.orderBy(projectFabrics.created_at)
		.limit(1);
	return earliest?.id ?? null;
}

/** The name of Fabric `fabricId`, or null when the environment is placed on none. */
async function fabricNameOf(db: ReturnType<typeof getServiceDb>, fabricId: string | null): Promise<string | null> {
	if (!fabricId) return null;
	const [f] = await db.select({ name: projectFabrics.name }).from(projectFabrics).where(eq(projectFabrics.id, fabricId)).limit(1);
	return f?.name ?? null;
}

/**
 * The environment of project `projectId` named `name` (an already-normalized slug), as the wire
 * answers it, or null. Lets a repeated `create_environment` find what the first call created.
 */
export async function findEnvironmentByName(projectId: string, name: string): Promise<EnvironmentWire | null> {
	const db = getServiceDb();
	const [row] = await db
		.select()
		.from(projectEnvironments)
		.where(and(eq(projectEnvironments.project_id, projectId), eq(projectEnvironments.name, name)))
		.limit(1);
	return row ? toEnvironmentWire(row, await fabricNameOf(db, row.fabric_id)) : null;
}

/**
 * Adds environment `input` to project `projectId` for `actor`, who may `edit` it. A shared placement
 * (`namespace`, `vcluster`) lands on the named Fabric, or the one the project's default environment
 * is on; `dedicated` owns a new Fabric, which the provisioner creates, so it takes none here.
 */
export async function addProjectEnvironment(
	actor: Actor,
	projectId: string,
	input: AddEnvironmentInput,
): Promise<AddEnvironmentOutcome> {
	const db = getServiceDb();
	const { name, placement_mode: mode } = input;

	// A shared placement MUST land on an existing Fabric, defaulting to the project's default one —
	// which is what makes a second tier free rather than a second cluster.
	let fabricId: string | null = null;
	if (mode !== "dedicated") {
		fabricId = input.fabric ? await findFabricByName(db, projectId, input.fabric) : await findDefaultFabric(db, projectId);
		if (!fabricId) {
			return input.fabric
				? { ok: false, reason: "fabric_not_found", message: `Fabric "${input.fabric}" not found in this project` }
				: { ok: false, reason: "no_fabric", message: "Project has no Fabric to place this environment onto" };
		}
	}

	// #6551: a namespace placement may not use a namespace the platform or the host environment uses on
	// the shared cluster — the static list, plus the namespaces the host's own BYO charts chose — nor one
	// another placement on the Fabric resolves to. Checked against the namespace it would actually deploy
	// into: its own, or its name's slug when it has none. The runner refuses the same at deploy; this
	// refuses it up front.
	//
	// #6575: the check and the insert share one transaction under the project's namespace lock, which
	// attachByoChart takes too. A chart attached into this namespace concurrently either committed
	// first, and the check reads it, or waits for this insert and then refuses itself.
	let outcome: { refusal: string } | { row: typeof projectEnvironments.$inferSelect | undefined };
	try {
		outcome = await db.transaction(async (tx) => {
			if (mode === "namespace" && fabricId) {
				const ns = effectivePlacementNamespace({ name, namespace: input.namespace });
				const refusal = await claimPlacementNamespace(tx, projectId, fabricId, ns);
				if (refusal) return { refusal };
			}
			const [row] = await tx
				.insert(projectEnvironments)
				.values({
					project_id: projectId,
					user_id: actor.userId,
					org_id: actor.orgId,
					name,
					stage: input.stage,
					status: "DRAFT",
					// TRUE WHEN THE PROJECT HAS NONE — see the same expression in
					// app/server/actions/projects.ts. A flat `false` made a project that had reached zero
					// environments unrepairable: the constraint trigger refuses the very insert that would
					// fix it, and the CLI surfaced that as a raw 500.
					is_default: sql<boolean>`NOT EXISTS (
						SELECT 1 FROM public.project_environments e
						 WHERE e.project_id = ${projectId}::uuid AND e.is_default
					)`,
					region: input.region ?? null,
					fabric_id: fabricId,
					placement_mode: mode,
					namespace: input.namespace ?? null,
					...(input.lifecycle ? { lifecycle: input.lifecycle } : {}),
				})
				.returning();
			return { row };
		});
	} catch (err) {
		if (isUniqueViolation(err)) {
			return { ok: false, reason: "name_taken", message: `Environment "${name}" already exists` };
		}
		throw err;
	}
	if ("refusal" in outcome) {
		return { ok: false, reason: "namespace_taken", message: `namespace: ${outcome.refusal}` };
	}
	if (!outcome.row) throw new Error("Failed to create environment");

	// Committed: "created environment staging" (#10688, A-34), as the actor the CLI or MCP request
	// stands for. Fire-and-forget; a lost write is counted and alerts (lib/authz/activity.ts).
	recordActivity(actor, "environment.created", { type: "project", id: projectId }, {
		resourceName: outcome.row.name,
		place: { projectId, environmentId: outcome.row.id },
	});

	// The Fabric's NAME, not necessarily the one the caller typed: a shared placement with no `fabric`
	// lands on the project's default Fabric, and echoing back which one is the confirmation that matters.
	return { ok: true, environment: toEnvironmentWire(outcome.row, await fabricNameOf(db, fabricId)) };
}
