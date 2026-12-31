// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one function that creates a project, whatever surface asked.
//
// The console's `createProject` action (which MCP's `create_project` and the in-console assistant
// reach through `tryCreateProject`) and the CLI's `POST /api/cli/projects` each AUTHORIZE their own
// caller, the way their surface authorizes, and then call this with the actor they resolved. Nothing
// here asks who the caller is again: it takes the actor as given, so it must never be reachable from
// a request without a guard in front of it. That is also why it is not in the `"use server"` action
// file, where every export is a POST-addressable action.
//
// What it does, in one transaction on the RLS-enforced connection scoped to the actor's org:
//   1. with an idempotency key, answer a create that already carried it (replay or refusal);
//   2. refuse a cloud account the caller may not use;
//   3. insert the project, its Fabric, its environments and its org edge
//      (`insertProjectWithDefaultFabric`), with the key on the row;
//   4. write the design's components, or the CLI's node shape;
//   5. write the CREATED audit row.
// A refusal or a failure anywhere rolls all of it back.
//
// THE KEY. `projects_org_id_create_key` is unique on (org, key hash), so two creates with one key
// cannot both commit: the second insert waits for the first transaction and then fails on the index.
// That failure (or the name index's, whichever the database checks first) is answered after the
// rollback from the row that won: the same request is a replay of it, any other request is
// {@link CreateKeyReusedError}. The key hash already names the surface, the organization and the
// caller, so one caller's key never meets another's. Deleting the project frees its key.

import "server-only";

import type { CreateProjectInput } from "@/app/server/actions/projects";
import { webhookCaConsumersSchema } from "@/lib/addons/webhook-ca-consumers";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import type { Actor } from "@/lib/authz/types";
import { assertNoNewCredentials } from "@/lib/cloud-providers/credential-knobs";
import { assertDesignIdentitiesUsable } from "@/lib/cloud-providers/design-identities";
import { assertDataServiceLimits } from "@/lib/cloud-providers/data-service-limits-store";
import { insertCreateTimeClusters, type CreateClusterShape } from "@/lib/cli/create-cluster-shape";
import { type Tx, withScope } from "@/lib/db";
import { cloudIdentities, projectEnvironments, projects } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import {
	CreateKeyTakenError,
	insertProjectWithDefaultFabric,
	isProjectNameTaken,
	ProjectNameTakenError,
	type CreateProjectCoreResult,
} from "@/lib/queries/projects";
import { recordProjectCreated, type ProjectCreateSurface } from "@/lib/projects/created-audit";
import { ProjectNameInvalidError, projectNameProblem } from "@/lib/projects/name-problem";
import { regionProblem } from "@/lib/projects/region-problem";
import { writeComponents } from "@/lib/projects/write-components";
import { projectColumns } from "@/lib/queries/project-columns";
import { normalizeProjectName } from "@/lib/utils/slugify";

/** The project fields every surface sends: the `project` member of a console design. */
export type CreateProjectFields = CreateProjectInput["project"];

/** An idempotency key and the request it came with, both as SHA-256 hex. */
export interface CreateKey {
	/** SHA-256 over the surface, the organization, the caller and the caller's key. */
	readonly keySha256: string;
	/** SHA-256 of the whole request the key was sent with. */
	readonly requestSha256: string;
}

/** One create request, as a surface hands it over after authorizing its caller. */
export interface CreateProjectRequest {
	readonly surface: ProjectCreateSurface;
	readonly project: CreateProjectFields;
	/** The console design's components, written to the default environment. Absent: none (the CLI). */
	readonly design?: CreateProjectInput;
	/** The CLI's node shape, written as a cluster row on each dedicated environment. */
	readonly clusterShape?: CreateClusterShape | null;
	readonly key?: CreateKey;
}

/** What a create answered: a project it made, or the one an earlier create with the same key made. */
export interface CreateProjectOutcome {
	readonly kind: "created" | "replayed";
	readonly project: CreateProjectCoreResult["project"];
	/** The default environment, with its stage. */
	readonly defaultEnv: CreateProjectCoreResult["defaultEnv"];
}

/** The same idempotency key, sent earlier with a different request. Nothing was written. */
export class CreateKeyReusedError extends Error {
	constructor() {
		super("This idempotency key was already used for a different create request.");
		this.name = "CreateKeyReusedError";
	}
}

/**
 * A console create whose idempotency key is empty or longer than the action takes. Refused rather than
 * ignored: an ignored key turns the caller's retry into a second create, answered "name taken".
 */
export class CreateKeyInvalidError extends Error {
	constructor(max: number) {
		super(`An idempotency key must be 1 to ${max} characters.`);
		this.name = "CreateKeyInvalidError";
	}
}

/** The project a key created, as `keyedProject` reads it: the row clients see, and the hash kept beside it. */
interface KeyedProject {
	readonly project: CreateProjectCoreResult["project"];
	readonly defaultEnv: CreateProjectCoreResult["defaultEnv"];
	/** SHA-256 of the request the key first came with; compared here, never returned. */
	readonly requestSha256: string | null;
}

/**
 * The project the ACTING PERSON created in the actor's org under this key, with its default
 * environment and the request the key came with; null when they have none.
 *
 * The key digest already covers the surface, the organization, the person and (for a token) the
 * token, so another caller's key cannot equal it. The person filter states the same rule in the
 * query, so a replay can only ever hand back the caller's own create.
 */
async function keyedProject(tx: Tx, actor: Actor, keySha256: string): Promise<KeyedProject | null> {
	const [row] = await tx
		.select({
			project: projectColumns,
			requestSha256: projects.create_request_sha256,
			envId: projectEnvironments.id,
			stage: projectEnvironments.stage,
		})
		.from(projects)
		.leftJoin(
			projectEnvironments,
			and(eq(projectEnvironments.project_id, projects.id), eq(projectEnvironments.is_default, true)),
		)
		.where(
			and(
				eq(projects.org_id, actor.orgId),
				eq(projects.user_id, actor.userId),
				eq(projects.create_key_sha256, keySha256),
			),
		)
		.limit(1);
	if (!row) return null;
	return {
		project: row.project,
		defaultEnv: { id: row.envId ?? "", stage: row.stage ?? "" },
		requestSha256: row.requestSha256,
	};
}

/**
 * The answer a create with `key` would give WITHOUT checking anything else: the project the key
 * already made (a replay of the same request; {@link CreateKeyReusedError} for another), or null when
 * the key made nothing yet. For a surface that reads things before it builds the request (the CLI's
 * template and scans), so a replay is answered from the first create, not refused by a read that has
 * since changed.
 */
export async function replayCreate(actor: Actor, key: CreateKey): Promise<CreateProjectOutcome | null> {
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const keyed = await keyedProject(tx, actor, key.keySha256);
		return keyed ? answerKeyed(key, keyed) : null;
	});
}

/** The answer to a key a project already carries: a replay of the same request, else a refusal. */
function answerKeyed(key: CreateKey, keyed: KeyedProject): CreateProjectOutcome {
	if (keyed.requestSha256 !== key.requestSha256) throw new CreateKeyReusedError();
	return { kind: "replayed", project: keyed.project, defaultEnv: keyed.defaultEnv };
}

/** The cloud of the account `identityId`, as this transaction sees it; null without one or when not visible. */
async function identityProvider(tx: Tx, identityId: string | null): Promise<string | null> {
	if (identityId === null) return null;
	const [row] = await tx
		.select({ provider: cloudIdentities.provider })
		.from(cloudIdentities)
		.where(eq(cloudIdentities.id, identityId))
		.limit(1);
	return row?.provider ?? null;
}

/**
 * Creates a project for an actor its surface has ALREADY authorized for `create` on `project`.
 *
 * Throws the typed refusals its callers map to their own answers: {@link ProjectNameInvalidError},
 * `ProjectNameTakenError`, {@link CreateKeyReusedError}, `CredentialKnobRefusedError`,
 * `CloudIdentityRefusedError`, `CloudNotOfferedError`, `RegionUnknownError` and
 * `NoDedicatedEnvironmentError`. Anything
 * else is a defect, and the caller answers it without its text.
 */
export async function createProjectFromRequest(
	actor: Actor,
	request: CreateProjectRequest,
): Promise<CreateProjectOutcome> {
	const problem = projectNameProblem(request.project.project_name);
	if (problem) throw new ProjectNameInvalidError(problem);
	// A closed enum, parsed rather than trusted: an unknown consumer would install cert-manager on a
	// claim nothing verified.
	const webhook_ca_consumers = webhookCaConsumersSchema.parse(request.project.webhook_ca_consumers ?? []);
	// A NEW project stores nothing yet, so no credential in a component's provider_config is
	// grandfathered: every one is refused before any row is written (#5565).
	if (request.design) assertNoNewCredentials(request.design, []);
	const project_name = normalizeProjectName(request.project.project_name);
	const key = request.key;

	try {
		return await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
			// A key a committed project already carries is answered before anything is checked again:
			// the name it took is now taken, by itself.
			if (key) {
				const keyed = await keyedProject(tx, actor, key.keySha256);
				if (keyed) return answerKeyed(key, keyed);
			}
			if (request.design) {
				// Every cloud identity the design names must be one this caller may use (an org identity,
				// or the caller's own personal one).
				await assertDesignIdentitiesUsable(tx, request.design, {
					orgId: actor.orgId,
					personalAuthorId: personalIdentityAuthor(actor),
				});
				// One database and one cache on the clouds that build only the first.
				await assertDataServiceLimits(tx, request.design);
			}
			// The region must be one the account's cloud can plan a project in (a known region of some
			// cloud without an account): a typed refusal now, not a failed plan later
			// (lib/projects/region-problem.ts).
			const regionRefusal = regionProblem(
				request.project.region,
				await identityProvider(tx, request.project.cloud_identity_id ?? null),
			);
			if (regionRefusal) throw regionRefusal;
			const { project, defaultEnv } = await insertProjectWithDefaultFabric(tx, {
				project_name,
				region: request.project.region,
				cloud_identity_id: request.project.cloud_identity_id ?? null,
				iac_version: request.project.iac_version,
				environment_stage: request.project.environment_stage,
				placement_mode: request.project.placement_mode,
				environments: request.project.environments,
				webhook_ca_consumers,
				owner: actor.userId,
				orgId: actor.orgId,
				createKey: key,
			});
			if (request.design) await writeComponents(tx, project.id, defaultEnv.id, request.design);
			// The CLI's node shape, as an explicit cluster row on each dedicated environment. With none,
			// nothing is written and the template default applies.
			if (request.clusterShape) await insertCreateTimeClusters(tx, project.id, request.clusterShape);
			await recordProjectCreated(tx, {
				projectId: project.id,
				userId: actor.userId,
				projectName: project_name,
				// The default environment's own stage: a matrix may make it something other than the
				// request's `environment_stage`.
				environmentStage: defaultEnv.stage,
				environmentId: defaultEnv.id,
				credential: actor.credential,
				credentialRef: actor.credentialRef,
				surface: request.surface,
				idempotencyKey: key?.keySha256,
				requestSha256: key?.requestSha256,
			});
			return { kind: "created" as const, project, defaultEnv };
		});
	} catch (err) {
		// A concurrent create with the same key committed first. Its insert and this one met on the key
		// index or on the name index, whichever the database checked first; either way the answer is
		// the winner's, read now that this transaction has rolled back.
		if (key && (err instanceof CreateKeyTakenError || err instanceof ProjectNameTakenError || isProjectNameTaken(err))) {
			const keyed = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
				keyedProject(tx, actor, key.keySha256),
			);
			if (keyed) return answerKeyed(key, keyed);
		}
		if (err instanceof CreateKeyTakenError) throw new CreateKeyReusedError();
		if (!(err instanceof ProjectNameTakenError) && isProjectNameTaken(err)) {
			throw new ProjectNameTakenError(project_name);
		}
		throw err;
	}
}
