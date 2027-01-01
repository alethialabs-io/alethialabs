"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { settlePendingRenewal, takePendingRenewal } from "@/lib/evidence/pending-exception";
import { projectOrgRefusal } from "@/lib/projects/project-org";
import { surfaceOf } from "@/lib/projects/created-audit";
import { applyRegionMove } from "@/lib/projects/region-move-write";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { notFound } from "next/navigation";
import { z } from "zod";
import { evaluate, resolveK8sVersion } from "@/lib/compat";
import { asCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import {
	CredentialKnobRefusedError,
	stripDesignCredentials,
} from "@/lib/cloud-providers/credential-knobs";
import { assertDesignStoresNoNewCredentials } from "@/lib/cloud-providers/credential-knob-store";
import {
	assertDesignIdentitiesUsable,
	CloudIdentityRefusedError,
} from "@/lib/cloud-providers/design-identities";
import {
	assertDataServiceLimits,
	DataServiceLimitRefusedError,
} from "@/lib/cloud-providers/data-service-limits-store";
import {
	type AddedEnvironmentPlacement,
	addedEnvironmentPlacementSchema,
	defaultAddedPlacement,
	placementHost,
} from "@/lib/validations/added-environment-placement";
import { deriveDuplicateName } from "@/lib/validations/project-form.schema";
import { claimPlacementNamespace } from "@/lib/projects/placement-namespace-claim";
import { effectivePlacementNamespace } from "@/lib/validations/placement-namespace";
import { signedJob } from "@/lib/db/signed-job";
import { DELETE_BLOCKED_CODE, deleteBlockedMessage } from "@/lib/deletion/blockers";
import { listDeleteBlockers } from "@/lib/deletion/list";
import { deleteProjectIn } from "@/lib/deletion/project-delete";
import { environmentStateKey, removeStateCopies } from "@/lib/deletion/state-copies";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { recordAllowed } from "@/lib/authz/activity";
import { authorize, authorizeDeferred, authorizeRead, currentActor } from "@/lib/authz/guard";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { ApplyAuthorizationError, requireApplyAuthorization } from "@/lib/approvals/types";
import {
	configurationHashOf,
	PlanBindingError,
	resolveReviewedPlan,
} from "@/lib/approvals/plan-binding";
import { actorIdentityWhere } from "@/lib/runners/claim-identity";
import { readLiveRunnerPool } from "@/lib/runners/live-runner-pool";
import {
	RUNNER_CAPABILITY_ENVIRONMENT_TIER,
	environmentTierQueueRefusal,
	environmentTierSnapshot,
	iacEngineSnapshot,
} from "@/lib/runners/snapshot-capabilities";
import { assertRunnerInOrg } from "@/lib/authz/runner-org";
import { connectorPermissionRefusalForIdentityId } from "@/lib/cloud-providers/permissions/preflight";
import type { CloudProvider } from "@/lib/db/schema/enums";
import { getServiceDb, type Tx, withActorScope, withScope } from "@/lib/db";
import { assertComponentWritable } from "@/lib/management-mode/gate";
import { GitManagedWriteRefusedError } from "@/lib/management-mode/refusal";
import { writeComponents } from "@/lib/projects/write-components";
import { type CreateKeyFor, createProjectForCaller, tryCreateProjectForCaller } from "@/lib/projects/create-for-caller";
import { CreateKeyInvalidError } from "@/lib/projects/create";
import { consoleCreateKey, createRequestHash } from "@/lib/projects/request-hash";
import { type CreateRefusalCode as CreateCallerRefusalCode, createRefusalFor } from "@/lib/projects/create-refusals";
import { ProjectNameInvalidError, projectNameProblem } from "@/lib/projects/name-problem";
import {
	clusterAdminsByCluster,
	serviceBindingsByOwner,
} from "@/lib/db/normalized-reads";
import {
	EnvStateConflictError,
	type EnvTransitionContext,
	envFootprint,
	partialDeploySql,
	tornDownSql,
	transitionEnv,
} from "@/lib/db/env-status";
import {
	auditLog,
	cloudIdentities,
	type EnvironmentStage,
	type Job,
	jobs,
	type NewJob,
	type PlacementMode,
	type Project,
	type ProjectEnvironment,
	type ProjectFabric,
	projectCaches,
	projectCluster,
	projectContainerRegistries,
	projectChartWorkloads,
	projectDatabases,
	projectDns,
	projectEnvironments,
	gitPrPlans,
	projectFabrics,
	projectHelmRegistries,
	projectAddons,
	projectIacSources,
	projectNetwork,
	projectNosqlTables,
	projectObservability,
	projectPreviewConfig,
	projectQueues,
	projectRepositories,
	projectSourceRepos,
	projectSecrets,
	projectServices,
	projectStorageBuckets,
	projectTopics,
	projects,
} from "@/lib/db/schema";
import {
	resolveAddOnInstall,
	resolveByoChartInstall,
} from "@/lib/addons/catalog";
import type { ChartWorkloadOverlay } from "@/lib/addons/chart-overlay";
import { isByoIacEnabled } from "@/lib/addons/byo-iac-flag";
import { byoAdmissionSnapshot } from "@/lib/addons/byo-admission";
import { readGitopsDeployStatus } from "@/lib/gitops/deploy-status";
import { type GitopsDeploySnapshot, gitopsDeployRefusal } from "@/lib/git/gitops-support";
import {
	byoAdmissionEnforceInput,
	writeByoAdmissionEnforce,
} from "@/lib/environments/byo-admission-write";
import { placementHostNamespaces } from "@/lib/queries/placement-host-namespaces";
import type { AddOnInstallSpec } from "@/lib/addons/types";
import {
	normalizeWebhookCaConsumers,
	type WebhookCaConsumer,
} from "@/lib/addons/webhook-ca-consumers";
import { resolveClassificationSnapshot } from "@/lib/classification/snapshot";
import { resolveServingCluster } from "@/lib/queries/cluster-for-env";
import {
	FabricHasLiveTenantsError,
	readLiveFabricTenants,
} from "@/lib/queries/destroy-tree";
import { pickDefaultEnvironment } from "@/lib/queries/default-environment";
import {
	envScope,
	readEnvComponents,
} from "@/lib/queries/project-components-read";
import { listAssignmentsFor } from "@/lib/queries/classification";
import {
	assertProjectCloudOffered,
	type EnvironmentSpec,
	insertProjectWithDefaultFabric,
	isEnvironmentNameTaken,
	isProjectNameTaken,
	ProjectNameTakenError,
} from "@/lib/queries/projects";
import {
	HETZNER_DB_ENGINES,
	hetznerDataServicesToAddOns,
	hetznerNodeNameProblem,
	type HetznerChartedKind,
} from "@/lib/cloud-providers/hetzner-services";
import { unsupportedKindsFor } from "@/lib/cloud-providers/unsupported-kinds";
import { CloudNotOfferedError } from "@/lib/cloud-providers/availability";
import {
	type PlacementRow,
	resolveComponentPlacement,
} from "@/lib/cloud-providers/placement";
import {
	type CloudProviderSlug,
	type ConversionWarning,
	convertProjectConfig,
	dbEngineFamily,
	DEFAULT_K8S_VERSION,
	effectiveCapacityModeForCloud,
	getProvider,
	dnsZoneUnsupportedReasonForCloud,
	keylessUnavailableReasonForCloud,
	wafUnavailableReasonForCloud,
} from "@/lib/cloud-providers";
import type { NodeKind } from "@/components/design-project/canvas/graph/types";
import { assertJobQuotaAllowed } from "@/lib/billing/job-quota";
import { assertUsageAllowed, UsageLimitError } from "@/lib/billing/usage-guard";
import { newTraceparent } from "@/lib/observability/trace";
import { notifyScaler } from "@/lib/scaler";
import { designInventory } from "@/lib/promotions/diff";
import type { CandidateComponentWrite } from "@/lib/git/pr-loop/candidate";
import {
	applyCandidateWrites,
	CandidateWriteRefusedError,
	withRolledBackScope,
} from "@/lib/git/pr-loop/candidate-writes";
import { prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import {
	type PullRequestPlanRefusal,
	readPullRequestPlanTarget,
} from "@/lib/git/pr-loop/plan-target";
import type { ProjectFormData } from "@/lib/validations/project-form.schema";
import type {
	ClusterAdmin,
	ServiceBinding,
	TopicSubscription,
	VerifyOverrideInput,
	DesignRename,
	DesignWriteAuditChanges,
} from "@/types/jsonb.types";
import type { EventVia } from "@/lib/events/kinds";
import {
	serviceContractFields,
	withServiceContractFields,
} from "@/lib/projects/service-contract-columns";
import {
	assertServiceHostnamesUnclaimed,
	designServiceExposure,
	ServiceHostnameClaimedError,
	snapshotServiceExposure,
	withDesignServiceExposure,
} from "@/lib/projects/service-exposure";
import { diffDesignRows, diffProjectRow } from "@/lib/design-history/diff";
import { designActivityChanges, designChangeRecord } from "@/lib/design-history/record";
import {
	environmentNameProblem,
	normalizeEnvironmentName,
} from "@/lib/validations/names";
import { legacyDerivedNames, normalizeProjectName, slugify } from "@/lib/utils/slugify";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { sentence } from "@/i18n/sentences";
import { projectColumns } from "@/lib/queries/project-columns";

/**
 * A refusal to queue a job that the USER can act on — every one of them names its remedy ("link a
 * cloud account", "remove the binding", "rename it in the canvas"). Raised by the deploy-time gates
 * in {@link buildConfigSnapshot} and {@link assertIacSourceQueueable}.
 *
 * WHY A TYPE (#5445). These gates throw, and that is right for the CLI route (`POST /api/jobs`),
 * whose handler turns a thrown message into a JSON body the CLI prints. But the console calls the
 * same actions as `"use server"` exports, and a production build replaces a thrown message with a
 * digest — so a user pressing Deploy on a project with no cloud account was told nothing. The type
 * is what lets {@link refusalAsValue} return THESE as `{ ok: false, error }` while every other
 * failure keeps throwing: an unexpected error may carry query text, the user cannot act on it, and
 * its redaction is the correct behaviour (see {@link ProjectRefusal}).
 *
 * NOT exported: in a `"use server"` file every runtime export becomes a POST-addressable action.
 */
class JobRefusalError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JobRefusalError";
	}
}

/**
 * Mirrors the Go provisioner gate (packages/core/provisioner/placement.go):
 * a CORE resource placed on a cloud account other than the project's primary one is
 * a hot cross-cloud data-plane edge we can't provision yet. Thrown before a job is
 * queued so the user fails fast.
 */
function placementGateError(resourceType: string, name: string): Error {
	return new JobRefusalError(
		`Cross-cloud ${resourceType} "${name}" targets a different cloud account than this stack's core. ` +
			"Hot cross-cloud data-plane edges (compute reaching a primary datastore in another cloud) are on " +
			"the roadmap and require cross-cloud networking that isn't available yet — move this resource onto " +
			"the stack's primary cloud, or model it as an independent per-cloud stack.",
	);
}

/**
 * Deploy-time honesty gate (fail-closed), mirroring placementGateError's fail-fast shape:
 * Hetzner runs databases in-cluster via CloudNativePG, which is PostgreSQL-only. The palette,
 * inspector, and cross-cloud converter all filter the engine choice, but imported / AI-authored
 * / legacy configs can still carry another family — and without this gate the chart mapper
 * silently skips the database, so the deploy reports SUCCESS without it.
 */
function hetznerDbEngineGateError(name: string, engineFamily: string): Error {
	const label = engineFamily === "mysql" ? "MySQL" : `"${engineFamily}"`;
	return new JobRefusalError(
		`Database "${name}": ${label} databases can't be provisioned on Hetzner — the in-cluster ` +
			"CloudNativePG operator supports PostgreSQL only. Switch the database engine to PostgreSQL " +
			"or move the stack to a cloud with a managed service for this engine.",
	);
}

/**
 * Deploy-time honesty gate (fail-closed), same shape/placement as hetznerDbEngineGateError: reject a
 * database marked `iam_auth` on a cloud × engine cell that cannot honor it.
 *
 * The canvas disables the toggle with this exact reason, but the canvas is not a boundary — the CLI
 * writes `iam_auth` on any cloud (lib/cli/project-components.ts), an AI-composed graph can carry it,
 * and legacy rows predate the gate. This is the authoritative layer, and it THROWS rather than
 * clearing the flag: silently turning off a security setting at deploy time is the same defect one
 * layer up from the one #1510 fixes. The renderer refuses these cells too, with the same sentence.
 */
function keylessAuthGateError(name: string, reason: string): Error {
	return new JobRefusalError(
		`Database "${name}": ${reason} Turn IAM authentication off for this database, or move it to a ` +
			"cloud that supports keyless database auth.",
	);
}

/**
 * Deploy-time honesty gate (fail-closed), same shape/placement as hetznerDbEngineGateError:
 * reject a component whose KIND the target cloud's built-in template can't provision. The palette
 * hides these kinds per provider (UNSUPPORTED_KINDS_BY_PROVIDER, node-registry.ts), but a
 * cloud-switch or an AI-composed graph can still carry one — and without this gate the snapshot
 * mapper silently drops it, so the deploy reports SUCCESS without the component. The blocked set is
 * derived from the SAME single source the palette uses, so un-hiding a kind there disarms the gate.
 */
function unsupportedKindGateError(
	kind: NodeKind,
	provider: string,
	name: string,
): Error {
	const cloud = getProvider(provider).name;
	const hint: Partial<Record<NodeKind, string>> = {
		bucket:
			"object storage has no native path — deploy the MinIO marketplace add-on for in-cluster S3-compatible storage, or move the stack to a cloud with managed object storage",
		topic:
			"there is no managed pub/sub service — move the stack to a cloud with managed messaging (e.g. AWS SNS)",
		nosql:
			"there is no managed NoSQL service — move the stack to a cloud with one (e.g. AWS DynamoDB)",
	};
	const detail =
		hint[kind] ?? `"${kind}" components have no provisioning path here`;
	return new JobRefusalError(
		`Component "${name}" (${kind}) can't be provisioned on ${cloud}: ${detail}.`,
	);
}

// ============================================================
// Refusals — a reason the user can read, not a digest.
// ============================================================

/**
 * A refusal the user is meant to READ, returned rather than thrown.
 *
 * `"use server"` compiles every export of this file into a POST-addressable Server Action, and in a
 * PRODUCTION build (which is what the `qa` gate leg drives — `next build` + `next start`) Next
 * **redacts a thrown `Error`'s message and substitutes a `digest`**. So `throw new Error("…already
 * exists")` is not a way to tell anybody anything: the sentence the action wrote is replaced before
 * it reaches the client, and `toast.error(e.message)` renders the redaction. That is #4644.
 *
 * Only a refusal — something the user did, and can undo — travels this way. An UNEXPECTED failure
 * still throws: it may carry query text or infrastructure detail, the user cannot act on it, and
 * the redaction is then the correct behaviour rather than the bug. A wrapper that turned every
 * error into an `{ ok: false }` would present a defect as advice.
 *
 * The field is `error` and not `reason` because that is this console's existing shape —
 * `ConnectorCredentialResult` (`actions/connectors.ts`) and `addChannel` (`actions/alerts.ts`)
 * already return it, and their forms already narrow on `ok`. #4644's body says `reason`; a second
 * spelling of one idea is the drift CLAUDE.md §6 exists to stop, so the house word wins.
 *
 * NOT exported. It is the shared arm of the three result unions below, which ARE — a client narrows
 * on `res.ok` and never names this type. Exporting it only adds a row to `check:dead-code`'s unused
 * list, and a name nobody imports is a name that drifts.
 */
type ProjectRefusal = { ok: false; error: string };

/**
 * Why a create was refused when the refusal is not about a field on the form: the caller's
 * (`forbidden`, `read_only`, `scope`, lib/projects/create-refusals.ts), or `key_reused` — the same
 * idempotency key was sent before with a different request — or `key_invalid`, a key that is empty or
 * longer than {@link CONSOLE_KEY_MAX}. A form shows these above its button,
 * never on a field.
 */
export type CreateRefusalCode = CreateCallerRefusalCode | "key_reused" | "key_invalid" | "attempt_changed";

/** {@link tryCreateProject}'s result: the created project, or a refusal to render. */
export type CreateProjectResult =
	| { ok: true; project: Project }
	| (ProjectRefusal & { code?: CreateRefusalCode; field?: "region" });

/** {@link updateProjectName}'s result: the persisted name, or a refusal to render. */
export type UpdateProjectNameResult =
	| { ok: true; project_name: string }
	| ProjectRefusal;

/** {@link deleteProject}'s result: the deletion, or a refusal to render. */
export type DeleteProjectResult = { ok: true } | ProjectRefusal;

/**
 * {@link addEnvironment}'s and {@link duplicateEnvironment}'s result: the created environment, or
 * a refusal to render beside the name field.
 *
 * Two refusals travel this way, and both are the user's to fix by typing another name: the shared
 * env-name rule (`environmentNameProblem` — empty after slugging, or a word a console route
 * shadows), and a name this project already has. Both used to be THROWN — the first as
 * `throw new Error(problem)`, the second as a raw 23505 — and the new-environment dialog toasted
 * whatever arrived, which in a production build is a digest (#5445).
 */
export type AddEnvironmentResult =
	| { ok: true; environment: ProjectEnvironment }
	| ProjectRefusal
	| PlacementRefusal;

/** The sentence for an environment name this project already has. */
function environmentNameTakenRefusal(name: string): ProjectRefusal {
	return {
		ok: false,
		error: `This project already has an environment named "${name}". Choose another name.`,
	};
}

/**
 * A refusal about where an environment runs, answered beside the "Runs on" control rather than the
 * name: a project with no cluster to share, or a namespace the shared cluster already uses.
 */
type PlacementRefusal = { ok: false; error: string; field: "placement" };

/**
 * The placement columns of an environment added to project `projectId` as `name`, or the refusal
 * the person can act on.
 *
 * The host cluster is {@link placementHost} over the project's environments — the same rule the
 * dialog reads to decide what it offers, so what it offers is what this accepts. With no placement
 * given, the environment gets the one that works here ({@link defaultAddedPlacement}): a namespace
 * on the host when there is one, else a cluster of its own.
 *
 * `dedicated` owns a new cluster, which the provisioner creates, so it takes no Fabric here — the
 * same answer `alethia project env add` gives (lib/environments/add-environment.ts). `namespace`
 * takes the project's namespace lock and checks the namespace it would deploy into — reserved on the
 * host cluster, a host BYO chart's, or another placement's (#6551) — so the caller must insert in
 * the same `tx`.
 */
async function placeAddedEnvironment(
	tx: Tx,
	projectId: string,
	name: string,
	requested: AddedEnvironmentPlacement | undefined,
): Promise<
	| { ok: true; fabric_id: string | null; placement_mode: AddedEnvironmentPlacement }
	| PlacementRefusal
> {
	const envs = await tx
		.select({
			name: projectEnvironments.name,
			is_default: projectEnvironments.is_default,
			fabric_id: projectEnvironments.fabric_id,
			placement_mode: projectEnvironments.placement_mode,
		})
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, projectId))
		.orderBy(projectEnvironments.created_at);
	const host = placementHost(envs);
	const placement = requested ?? defaultAddedPlacement(host);
	if (placement === "dedicated") return { ok: true, fabric_id: null, placement_mode: "dedicated" };
	if (!host) {
		return {
			ok: false,
			field: "placement",
			error: "This project has no shared cluster yet, so a namespace has nowhere to run. Choose “Its own cluster”.",
		};
	}
	const refusal = await claimPlacementNamespace(
		tx,
		projectId,
		host.fabricId,
		effectivePlacementNamespace({ name }),
	);
	if (refusal) return { ok: false, field: "placement", error: refusal };
	return { ok: true, fabric_id: host.fabricId, placement_mode: "namespace" };
}

/**
 * Runs an environment insert, mapping the `(project_id, name)` unique violation onto the same
 * refusal the pre-check returns.
 *
 * The pre-check inside `run` answers the ordinary case; this catch answers the loser of two
 * concurrent adds of one name, which read the same rows and both passed it. The catch is OUTSIDE
 * the transaction on purpose: a failed statement aborts the transaction, so there is nothing to
 * return from inside it. Every other error — including `notFound()` — is rethrown untouched.
 */
async function insertEnvironmentOrRefuse(
	name: string,
	run: () => Promise<AddEnvironmentResult>,
): Promise<AddEnvironmentResult> {
	try {
		return await run();
	} catch (err) {
		if (isEnvironmentNameTaken(err)) return environmentNameTakenRefusal(name);
		throw err;
	}
}

/**
 * Records `environment.created` for an environment that now exists (#10688, A-34): "created environment
 * staging", not "updated project …". Nothing for a refusal. Like every environment lifecycle row here,
 * the resource is the project (so the project's own Activity still lists it), the recorded name is the
 * environment's (the catalogue's `{environment}`), and the environment is the row's place.
 */
function recordEnvironmentCreated(actor: Actor, projectId: string, result: AddEnvironmentResult): void {
	if (!result.ok) return;
	const env = result.environment;
	recordAllowed(actor, "edit", { type: "project", id: projectId }, {
		recordAs: "environment.created",
		resourceName: env.name,
		place: { projectId, environmentId: env.id },
	});
}

/** Whether `projectId` already has an environment stored under the slug `name`. */
async function environmentNameExists(
	tx: Tx,
	projectId: string,
	name: string,
): Promise<boolean> {
	const [row] = await tx
		.select({ id: projectEnvironments.id })
		.from(projectEnvironments)
		.where(
			and(
				eq(projectEnvironments.project_id, projectId),
				eq(projectEnvironments.name, name),
			),
		)
		.limit(1);
	return Boolean(row);
}


// ============================================================
// Types — form-facing shapes mapped to the project DB columns below.
// ============================================================

type ComponentInsert<T> = Omit<
	T,
	| "id"
	| "project_id"
	| "status"
	| "status_message"
	| "estimated_monthly_cost"
	| "created_at"
	| "updated_at"
>;

/**
 * What a design write (`updateProjectDesign`) can carry besides the design: the idempotency key of
 * the MCP design tools (lib/ai/mcp/design.ts). It is a SHA-256 hex the caller derived from the
 * organisation, the person and its own key, and it is recorded on the write's audit row, which is
 * append-only. A repeated tool call finds the row by it and answers with the first result instead of
 * writing again. A create takes {@link CreateProjectOptions} instead.
 */
export interface DesignWriteOptions {
	idempotencyKey?: string;
	/**
	 * The surface the write came through, as its caller knows it: the dock "console", the CLI design
	 * route "cli", the MCP design tools "mcp". Recorded on the Design history entry (#10694); without it
	 * the credential decides (lib/design-history/record.ts `designSurfaceOf`).
	 */
	surface?: EventVia;
	/** The approval the write was made under, when one was required; recorded on the entry. */
	approvalId?: string | null;
	/** Components this write renames: each keeps its row and id under the new name. */
	renames?: readonly DesignRename[];
}

/** A SHA-256 hex: the only shape a design-write idempotency key is recorded in. */
const DESIGN_WRITE_KEY = /^[0-9a-f]{64}$/;

/** The audit `changes` member that records `opts`' idempotency key; empty when there is none. */
function designWriteKey(opts: DesignWriteOptions | undefined): { idempotency_key?: string } {
	const key = opts?.idempotencyKey;
	return key && DESIGN_WRITE_KEY.test(key) ? { idempotency_key: key } : {};
}

/**
 * Whether writing `fields` over the stored row `row` changes any of its columns. A key that is not a
 * column of the row is not written, so it changes nothing; a row that could not be read counts as
 * changed, which is the conservative answer for a revision.
 */
function changesStoredRow(row: object | undefined, fields: object): boolean {
	if (!row) return true;
	const stored = new Map<string, unknown>(Object.entries(row));
	return Object.entries(fields).some(
		([key, value]) => value !== undefined && stored.has(key) && !isDeepStrictEqual(stored.get(key), value),
	);
}

export interface CreateProjectInput {
	project: {
		project_name: string;
		// M1: the project's INITIAL environment — createProject turns this into the project's
		// default `project_environments` row (name + stage), not a column on `projects`.
		environment_stage: EnvironmentStage;
		region: string;
		cloud_identity_id?: string | null;
		iac_version: string;
		// The default (Production) env's placement onto its first Fabric. Optional — defaults to
		// `dedicated` (the new Fabric's owner). Threaded so the placement selector (#844) can set it
		// instead of it being a literal; see insertProjectWithDefaultFabric. Ignored when
		// `environments` is present (the matrix carries its own per-env placement).
		placement_mode?: PlacementMode;
		// The full environment matrix from the placement selector (#844). When present, createProject
		// fans it out into a Fabric per `dedicated` env + one shared Fabric for the shared placements;
		// absent, the legacy Prod(dedicated)+Preview(namespace) shape is kept (see the core helper).
		environments?: EnvironmentSpec[];
		// The project-level webhook-CA marker (#4990): workloads that are NOT marketplace add-ons
		// but whose admission webhook needs the cert-manager controller for its CA. The AI
		// Workloads template sets `["kserve"]` — see `webhookCaConsumersForTemplate` in
		// lib/addons/webhook-ca-consumers.ts. Omitted = none. Written at CREATE only;
		// `updateProjectDesign` leaves the stored value alone.
		webhook_ca_consumers?: WebhookCaConsumer[];
	};
	network: ComponentInsert<typeof projectNetwork.$inferInsert>;
	cluster: Omit<
		ComponentInsert<typeof projectCluster.$inferInsert>,
		"cluster_name" | "cluster_endpoint"
	> & {
		// Form-only field (not a project_cluster column since the contract phase): admins persist to
		// the cluster_admins child table via the dual-child insert below.
		cluster_admins?: ClusterAdmin[];
	};
	dns: ComponentInsert<typeof projectDns.$inferInsert>;
	repositories: Omit<
		typeof projectRepositories.$inferInsert,
		"id" | "project_id" | "created_at" | "updated_at"
	>;
	source_repos?: Omit<
		typeof projectSourceRepos.$inferInsert,
		"id" | "project_id" | "created_at" | "updated_at"
	>[];
	databases?: Omit<
		ComponentInsert<typeof projectDatabases.$inferInsert>,
		"endpoint" | "reader_endpoint"
	>[];
	caches?: Omit<
		ComponentInsert<typeof projectCaches.$inferInsert>,
		"endpoint"
	>[];
	queues?: ComponentInsert<typeof projectQueues.$inferInsert>[];
	topics?: (ComponentInsert<typeof projectTopics.$inferInsert> & {
		// Form-only field (not a project_topics column since the contract phase): subscriptions
		// persist to the topic_subscriptions child table via the dual-child insert below.
		subscriptions?: TopicSubscription[];
	})[];
	nosql_tables?: ComponentInsert<typeof projectNosqlTables.$inferInsert>[];
	secrets?: ComponentInsert<typeof projectSecrets.$inferInsert>[];
	storage_buckets?: ComponentInsert<
		typeof projectStorageBuckets.$inferInsert
	>[];
	container_registries?: Omit<
		ComponentInsert<typeof projectContainerRegistries.$inferInsert>,
		"repository_url"
	>[];
	// Private chart-repo selections (helm_registry connector). No output column to strip.
	helm_registries?: ComponentInsert<
		typeof projectHelmRegistries.$inferInsert
	>[];
	// W1 — first-class application workloads. resolved_image is the W2 build's write-back
	// slot (output column, like registries.repository_url) — never part of a create/save.
	services?: (Omit<
		ComponentInsert<typeof projectServices.$inferInsert>,
		"resolved_image"
	> & {
		// Form-only field (not a project_services column since the contract phase, #1426): bindings
		// persist to the service_bindings child table via insertServiceBindings (lib/projects/write-components.ts).
		bindings?: ServiceBinding[];
	})[];
}

// ============================================================
// Create
// ============================================================

/**
 * What a console create can carry besides the design: the caller's own idempotency key, as the
 * caller chose it. The server binds it to the organization and the person and hashes the request
 * itself (`consoleKeyFor`); a digest sent from the browser is never taken as one.
 */
export interface CreateProjectOptions {
	/** Any string of 1 to 200 characters; the same key with the same design makes one project. */
	idempotencyKey?: string;
}

/** The longest idempotency key a console create takes. */
const CONSOLE_KEY_MAX = 200;

/**
 * The create key for a console create, derived on the server once the guard has named the caller:
 * the caller's key bound to the organization and the person, and the SHA-256 of the design. None
 * when no key was sent. A key that is not a string of 1 to {@link CONSOLE_KEY_MAX} characters is
 * refused ({@link CreateKeyInvalidError}), and only once the guard has run: the derivation is what
 * throws, and it is called after `authorize`, so the action answers nothing about its input first.
 */
function consoleKeyFor(data: CreateProjectInput, opts: CreateProjectOptions | undefined): CreateKeyFor | undefined {
	if (opts === undefined || !("idempotencyKey" in opts) || opts.idempotencyKey === undefined) return undefined;
	const raw = opts.idempotencyKey;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > CONSOLE_KEY_MAX) {
		return () => {
			throw new CreateKeyInvalidError(CONSOLE_KEY_MAX);
		};
	}
	return (actor) => ({
		keySha256: consoleCreateKey(actor.orgId, actor.userId, raw),
		requestSha256: createRequestHash(data),
	});
}

/**
 * Creates a project, THROWING on a refusal.
 *
 * Kept as the throwing shape because every caller destructures `{ project }` from it and a
 * `{ ok: false }` would reach them as `undefined` — a silent wrong answer where there is a loud one
 * today. The three are NOT the same kind of caller, and the difference is the part worth writing
 * down:
 *
 *   · {@link tryCreateProject} (just below) catches the throw and returns it, which is what makes
 *     the guard-then-parse ordering possible at all. Read its JSDoc before adding a check here.
 *   · `duplicateProjectForProvider` (below) is NOT in-process, which is what this bullet used to
 *     claim. It is an export of THIS `"use server"` file, so it is a POST-addressable action id of
 *     its own, and its one caller — `components/projects/duplicate-project-dialog.tsx` — is a
 *     `"use client"` component: every call is a Server Action round trip and every throw crosses
 *     the boundary. The comment's consequence ("no redaction; the thrown message is the message it
 *     gets") was therefore false in a production build, where the dialog's
 *     `toast.error(err.message)` rendered a digest. The remedy is the same one this bullet
 *     recommends for the canvas below — {@link tryDuplicateProjectForProvider} returns the refusal
 *     as a value, and the dialog renders it beside the name field (#4162).
 *   · the canvas's create-mode save
 *     (`components/design-project/canvas/design-project-canvas.tsx`) is a `"use client"` component,
 *     so its call IS a Server Action round trip and its `toast.error(e.message)` still renders a
 *     digest in a production build. That is #4644's defect surviving on a second screen. It is not
 *     fixed here because that file is #4279's scope; the remedy is one line — call
 *     {@link tryCreateProject} and render `res.error` — and #4644 records it.
 *
 * Client callers that must SHOW the refusal use {@link tryCreateProject}.
 *
 * The name is parsed HERE and NOWHERE ELSE on the server, so every path — the three above and
 * anything added later — gets the bound that `projects.project_name`'s unbounded `text()` column
 * does not give it. It is parsed on the line AFTER `authorize`, and that order is load-bearing: a
 * parse above the guard answers a question for a caller who has not cleared it. That is also why
 * the wrapper below re-asks nothing.
 */
export async function createProject(data: CreateProjectInput, opts?: CreateProjectOptions) {
	// The guard, the one create and its audit row live in lib/projects/create-for-caller.ts, which is
	// not a server action, so the MCP tools can hand it a key the server derived. Here the key is
	// derived from the caller's own key, after the guard has named the caller.
	return createProjectForCaller(data, consoleKeyFor(data, opts));
}

/**
 * Creates a project, RETURNING a refusal the caller can render.
 *
 * The user-facing half of #4644. `createProject` above throws, and a thrown message from a
 * `"use server"` export is redacted to a `digest` in a production build — so a name that is already
 * taken, or one no schema would accept, reached the user as a generic failure and the create simply
 * appeared not to work. This returns that sentence instead.
 *
 * ONLY the two refusals are mapped — a name that breaks a `project_name` rule, and a name the org
 * already holds. Anything else is rethrown on purpose: an unexpected error is a defect, not advice,
 * and rendering its text as though the user could act on it is worse than the digest. Callers keep
 * their `catch` for that case.
 *
 * **THIS FUNCTION ASKS NOTHING ABOUT THE INPUT BEFORE `createProject` DOES.** It is itself an export
 * of a `"use server"` file, so it is a POST-addressable action id of its own; any statement it makes
 * before delegating is a statement made before `authorize`. Validating here first — which is what
 * this wrapper did when it was written — turns the action into an input oracle an unauthenticated
 * POST can query: send a name, learn from the reply whether it is too long, unslugifiable or empty,
 * with no session and nothing written to the audit log. The rule therefore lives exactly once, in
 * `createProject`, BEHIND its guard, and reaches this wrapper as a caught {@link
 * ProjectNameInvalidError}. The ordering that matters is `authorize` → parse → write.
 *
 * @param data the same `CreateProjectInput` `createProject` takes
 * @param opts the same `CreateProjectOptions` `createProject` takes
 * @returns the created project, or `{ ok: false, error }` with a sentence to show
 */
export async function tryCreateProject(
	data: CreateProjectInput,
	opts?: CreateProjectOptions,
): Promise<CreateProjectResult> {
	const result = await tryCreateProjectForCaller(data, consoleKeyFor(data, opts));
	// The same key, sent before with a different request. From the create screen, whose key is the
	// draft's attempt id, that is an attempt resent with other values after the first may already have
	// made the project.
	if (!result.ok && result.code === "key_reused" && opts?.idempotencyKey !== undefined) {
		return {
			ok: false,
			code: "attempt_changed",
			error: "An earlier Create with other values may already have made this project. Check All projects before creating again.",
		};
	}
	return result;
}

/**
 * Reconcile an existing project's components to the desired canvas config (the
 * `graphToForm` output). Config is treated as desired-state: each component is matched to its stored
 * row by its identity and updated IN PLACE, keeping its id (#10694); new ones are inserted and only the
 * ones `data` no longer holds are deleted, all in one tx (lib/projects/write-components.ts).
 * Provisioned outputs/status repopulate on the next deploy via finalizeDeployment. The canvas persists
 * through this (via applyStagedChanges), as do the CLI design route and the MCP design tools.
 *
 * Each write records one Design history entry in its audit row — actor, surface, approval and the
 * structural diff (lib/design-history/) — in the same transaction, and once it committed a
 * `design.changed` Activity event when the design changed.
 */
export async function updateProjectDesign(
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
	opts?: DesignWriteOptions,
) {
	// Recorded after the write commits, as `design.changed` with its diff (A-33, A-34): `authorize()`
	// wrote "edited project" before any of the refusals below. A denial is still recorded, by the PDP.
	const actor = await authorizeDeferred("edit", { type: "project", id: projectId });
	const owner = actor.userId;
	const result = await withActorScope(actor, async (tx) => {
		// environment_stage seeds the default env at create time; not a project column.
		// webhook_ca_consumers is set at CREATE by the template and is not a canvas field: the canvas
		// form round-trips it (getProjectAsFormData), but a save must not be able to clear or widen
		// the marker that installs cert-manager, so it is dropped here and the stored value stands.
		// `region` is the region of THIS environment, not a project column to overwrite: a move is
		// written by `applyRegionMove` below (lib/projects/region-move.ts), which refuses one that
		// would strand resources and keeps the project's other environments where they are.
		const {
			environment_stage,
			webhook_ca_consumers,
			region: nextRegion,
			...projectFields
		} = data.project;
		void environment_stage;
		void webhook_ca_consumers;
		// Before ANY write, and before the write below replaces the rows a legacy value would be
		// recognised against: a credential in provider_config is refused unless it is already stored,
		// unchanged, in this project (#5565). This action is also the CLI design route's write path.
		await assertDesignStoresNoNewCredentials(tx, projectId, data);
		// Same position, same reason: every cloud identity the design names must be one this caller
		// may use, unless the project already stores it (so an existing binding stays editable).
		// Under a CLI service token `personalIdentityAuthor` is undefined, so only org identities pass.
		await assertDesignIdentitiesUsable(tx, data, {
			orgId: actor.orgId,
			personalAuthorId: personalIdentityAuthor(actor),
			existing: { projectId, environmentId },
		});
		// A second database or cache on a cloud whose template builds only the first is refused here,
		// not dropped at deploy (lib/cloud-providers/data-service-limits.ts).
		await assertDataServiceLimits(tx, data, projectId);
		// A public address another environment of this organization already serves is refused. Before
		// the write below, which replaces the stored claims this environment is allowed to keep (#10685).
		await assertServiceHostnamesUnclaimed(tx, data, { projectId, environmentId });
		// Before any other write, so a refused move leaves nothing half-saved.
		const regionMove = await applyRegionMove(tx, {
			projectId,
			environmentId,
			next: nextRegion,
			identityId: projectFields.cloud_identity_id,
		});
		// The `projects` row is shared by every environment's design. A save that changes it is not
		// attributed to one environment below, so it moves every environment's revision: otherwise a
		// stale patch to another environment would pass its revision check and write the old project
		// fields back over this save (a lost update).
		const [storedProject] = await tx.select(projectColumns).from(projects).where(eq(projects.id, projectId)).limit(1);
		const changesProjectRow = changesStoredRow(storedProject, projectFields);
		await tx
			.update(projects)
			.set(projectFields)
			.where(eq(projects.id, projectId));

		// Reconcile THIS environment's components only, in place (upsert by identity within the tx);
		// other environments of the project keep their own config.
		const written = await writeComponents(tx, projectId, environmentId, data, { renames: opts?.renames });

		const design = designChangeRecord(
			{ environmentId, actor, surface: opts?.surface, approvalId: opts?.approvalId ?? null },
			[
				...diffProjectRow(projectId, data.project.project_name, storedProject, projectFields),
				...diffDesignRows(written.before, written.after),
			],
		);
		const changes: DesignWriteAuditChanges = {
			project_name: data.project.project_name,
			// The environment whose design this row wrote: its revision is counted per environment
			// (lib/projects/design-revision.ts), so a save here does not make another one stale. A save
			// that changed the shared project row names none, which counts toward every environment.
			...(changesProjectRow ? {} : { environment_id: environmentId }),
			...(regionMove ? { region: { from: regionMove.from, to: regionMove.to } } : {}),
			...designWriteKey(opts),
			// The Design history entry (#10694): it always names its environment, whatever the above says.
			design,
		};
		await tx.insert(auditLog).values({
			project_id: projectId,
			user_id: owner,
			action: "UPDATED",
			changes,
		});

		return { success: true, design };
	});

	// Committed: the design changed, so "changed the design" is true now. A save that changed nothing
	// moved the revision but records no event.
	if (result.design.components.length > 0) {
		recordAllowed(actor, "edit", { type: "project", id: projectId }, {
			recordAs: "design.changed",
			place: { projectId, environmentId, approvalId: result.design.approval_id },
			details: { kind: "change", changes: designActivityChanges(result.design) },
			actor: { via: result.design.surface },
		});
	}
	return { success: result.success };
}

// ============================================================
// Read
// ============================================================

export async function getProjectsList() {
	const actor = await authorize("view", { type: "project" });
	const owner = actor.userId;
	return withActorScope(actor, async (tx) => {
		// M1: surface each project's default-environment name + status (the columns moved
		// off `projects` into project_environments) so list consumers keep reading them.
		const rows = await tx
			.select({
				project: projectColumns,
				env_name: projectEnvironments.name,
				env_status: projectEnvironments.status,
			})
			.from(projects)
			.leftJoin(
				projectEnvironments,
				and(
					eq(projectEnvironments.project_id, projects.id),
					eq(projectEnvironments.is_default, true),
				),
			)
			.orderBy(projects.created_at);
		const projectList = rows.map((r) => ({
			...r.project,
			environment_stage: r.env_name ?? "development",
			status: r.env_status ?? "DRAFT",
		}));
		return { projects: projectList };
	});
}

export async function getProject(
	projectId: string,
	environmentId?: string | null,
) {
	const actor = await authorize("view", { type: "project", id: projectId });
	return withActorScope(actor, async (tx) => {
		const [project] = await tx
			.select(projectColumns)
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		// A stale/deleted project id (e.g. after resolveProjectId, or a crawler) is a 404, not a bug —
		// notFound() renders the not-found page and the onRequestError filter treats it as expected.
		if (!project) notFound();

		// M1: the project's environments (default first). The active env (the given one, else the
		// default) surfaces as `project.environment_stage` / `project.status` and scopes the
		// component reads — config is environment-scoped, so each env loads its own services.
		const environments = await tx
			.select()
			.from(projectEnvironments)
			.where(eq(projectEnvironments.project_id, projectId))
			.orderBy(
				desc(projectEnvironments.is_default),
				projectEnvironments.created_at,
			);
		// `?? environments[0]` is gone (#4127): the database now refuses to commit a project whose
		// environments carry no default (`project_environments_one_default_check`,
		// lib/db/programmables.sql), so the fallback could only ever hide a broken invariant behind a
		// header, an "Env" column and a deploy target that each looked authoritative and could each
		// name a different environment. A project with NO environments still yields null, which every
		// consumer below already handles.
		// LAZY, and that is the whole point of the ordering. `pickDefaultEnvironment` THROWS on a
		// project whose environments carry no default, so calling it unconditionally made a broken
		// project 500 even when the caller had named a perfectly good `environment_id` — i.e. on the
		// one page an operator would open to look at the damage. An explicit id is answered from the
		// list without consulting the default at all.
		const named = environmentId
			? environments.find((e) => e.id === environmentId)
			: undefined;
		// `defaultEnv` is still needed on its own — `default_environment_id` in the return is the
		// project's DEFAULT, not the env being viewed — so it cannot simply collapse into `activeEnv`.
		// It follows the same lazy rule: when the caller named an environment, a broken project
		// degrades this field to `null` (already its value for a project with no environments) rather
		// than throwing, so the inspection page renders. When no id was named the default IS the
		// answer, and a violation is reported instead of guessed.
		const defaultEnv = named
			? (environments.find((e) => e.is_default) ?? null)
			: pickDefaultEnvironment(projectId, environments);
		const activeEnv = named ?? defaultEnv;

		/** Reads one environment's component rows (env-scoped). */
		async function readComponents(envId: string) {
			const c = await readEnvComponents(tx, projectId, envId);
			return {
				network: c.network ?? null,
				cluster: c.cluster
					? { ...c.cluster, cluster_admins: c.clusterAdmins }
					: null,
				dns: c.dns ?? null,
				repositories: c.repositories ?? null,
				source_repos: c.sourceRepos,
				databases: c.databases,
				caches: c.caches,
				queues: c.queues,
				topics: c.topics.map((t) => ({
					...t,
					subscriptions: c.topicSubs.get(t.id) ?? [],
				})),
				nosql_tables: c.nosqlTables,
				secrets: c.secrets,
				storage_buckets: c.storageBuckets,
				container_registries: c.containerRegistries,
				helm_registries: c.helmRegistries,
				// W3 bindings live in the service_bindings child table (JSONB dropped, #1426), so the
				// declared service→infra edges round-trip through form-data unchanged.
				// The contract columns (#10798) come back with NULL read as absent: the design validator
				// counts a `null` as set, so a NULL column would gate-refuse the next save.
				// `public` and `hostname` (#10685): `public` always, `hostname` only when set — the contract
				// takes a DNS label there, and a NULL column means the service's own name.
				services: c.services.map((s) => ({
					...withDesignServiceExposure(withServiceContractFields(s)),
					bindings: c.serviceBindings.get(s.id) ?? [],
				})),
			};
		}

		const components = activeEnv
			? await readComponents(activeEnv.id)
			: {
					network: null,
					cluster: null,
					dns: null,
					repositories: null,
					source_repos: [],
					databases: [],
					caches: [],
					queues: [],
					topics: [],
					nosql_tables: [],
					secrets: [],
					storage_buckets: [],
					container_registries: [],
					helm_registries: [],
					services: [],
				};

		let cloudProvider = "aws";
		if (project.cloud_identity_id) {
			const [ci] = await tx
				.select({ provider: cloudIdentities.provider })
				.from(cloudIdentities)
				.where(eq(cloudIdentities.id, project.cloud_identity_id))
				.limit(1);
			if (ci) cloudProvider = ci.provider;
		}

		// The cluster's OWN cloud (#5361): coalesce(project_cluster.cloud_identity_id,
		// projects.cloud_identity_id) → provider, through the same resolver the config snapshot
		// places it with. Only a cluster that carries a DIFFERENT identity costs a second read.
		const providerById = new Map<string, string>();
		if (project.cloud_identity_id)
			providerById.set(project.cloud_identity_id, cloudProvider);
		const clusterIdentityId = components.cluster?.cloud_identity_id ?? null;
		if (clusterIdentityId && clusterIdentityId !== project.cloud_identity_id) {
			const [own] = await tx
				.select({ provider: cloudIdentities.provider })
				.from(cloudIdentities)
				.where(eq(cloudIdentities.id, clusterIdentityId))
				.limit(1);
			if (own) providerById.set(clusterIdentityId, own.provider);
		}
		const clusterCloudProvider = resolveComponentPlacement(
			{
				cloud_provider: cloudProvider,
				cloud_identity_id: project.cloud_identity_id,
				region: project.region,
			},
			providerById,
			components.cluster,
		).cloud_provider;

		return {
			project: {
				...project,
				// The env being viewed (active), so the canvas/form reflect that environment. Sourced
				// from the env's `stage` pgEnum (a narrow EnvironmentStage), not its free-text `name` —
				// this IS the stage, and it lets getProjectAsFormData drop its narrowing helper.
				environment_stage: activeEnv?.stage ?? "development",
				status: activeEnv?.status ?? "DRAFT",
				// The env's region when it has its own (NULL inherits the project's): the design of an
				// environment reads and writes ITS region (lib/projects/region-move.ts).
				region: activeEnv?.region ?? project.region,
				default_environment_id: defaultEnv?.id ?? null,
			},
			environments,
			cloudProvider,
			/** The cloud the env's cluster deploys to: its own identity's, else `cloudProvider`. */
			clusterCloudProvider,
			components,
		};
	});
}

/**
 * Reconciles a SINGLE environment's components to `data` (in place, by identity), leaving the projects
 * row and every other environment untouched. Used by environment promotion to write the merged
 * candidate design into the target env before planning it. Unlike `updateProjectDesign`, it never
 * writes project-level fields (a promotion must not rename/re-region/re-cloud the project).
 */
export async function reconcileEnvironmentComponents(
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
) {
	const actor = await authorize("edit", { type: "project", id: projectId });
	const owner = actor.userId;
	return withActorScope(actor, async (tx) => {
		// Same guard as updateProjectDesign, before the write (#5565).
		await assertDesignStoresNoNewCredentials(tx, projectId, data);
		await writeComponents(tx, projectId, environmentId, data);
		return { success: true };
	});
}

// ============================================================
// Provision
// ============================================================

/**
 * A design to snapshot INSTEAD of the stored one (#6879, problem 12 of the git spec): the component
 * writes a pull request's `alethia.yaml` would make in the target environment. They are written, the
 * snapshot is read, and the transaction is rolled back, so nothing is stored
 * (lib/git/pr-loop/candidate-writes.ts).
 */
interface CandidateDesign {
	writes: readonly CandidateComponentWrite[];
}

/**
 * The frozen config snapshot of a job for one environment of a project, read as `actor`, with every
 * deploy-time gate applied. With `candidate` it is the snapshot of that candidate design rather than
 * the stored one, read in a transaction that is rolled back.
 */
async function buildConfigSnapshot(
	actor: Actor,
	projectId: string,
	environmentId?: string | null,
	jobKind: "plan" | "deploy" | "destroy" | "drift" = "deploy",
	candidate?: CandidateDesign,
) {
	// Scope to the ACTIVE ORG, not just the owner. `withOwnerScope` stamps `org_id = user_id`
	// (community assumption), so under a real multi-member org an ORG-scoped cloud_identity
	// (`scope='org'`, `org_id = actor.orgId ≠ userId`) is invisible → the identity lookup below
	// throws the misleading "Cloud account is not verified". Same fix as createProject.
	const owner = actor.userId;
	const orgId = actor.orgId;
	return withRolledBackScope({ ownerId: owner, orgId }, candidate !== undefined, async (tx) => {
		const [project] = await tx
			.select(projectColumns)
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		if (!project) notFound(); // stale/deleted id → 404, not a captured error
		// The job is filed under the project's org (the database refuses any other), while quota,
		// audit and idempotency are the actor's org's: so the work runs where the project lives.
		const orgRefusal = projectOrgRefusal(project.org_id, { userId: owner, orgId });
		if (orgRefusal) throw new JobRefusalError(orgRefusal);

		// M1: resolve which environment this job provisions (the given one, else the
		// project's default). Its `name` feeds the frozen snapshot `environment_stage`
		// key → the Go provisioner's tofu/S3 state path, unchanged.
		// #837: also resolve the Fabric it is placed onto + the effective destination namespace,
		// carried into the snapshot below so the #838 provisioner can route by placement.
		const { environment, fabric, namespace } = await resolveTargetEnvironment(
			tx,
			projectId,
			environmentId,
		);

		// A candidate design is written before anything below reads the components, through the
		// component write path itself, and the scope above rolls it back once the snapshot is read.
		if (candidate) {
			try {
				await applyCandidateWrites(tx, actor, projectId, environment.id, candidate.writes);
			} catch (err) {
				if (err instanceof CandidateWriteRefusedError) throw new JobRefusalError(err.message);
				throw err;
			}
		}

		if (!project.cloud_identity_id) {
			throw new JobRefusalError(
				"No cloud account linked to this project. Go to Connectors to connect.",
			);
		}

		// The identity this job will carry, and the claim route will hand the runner, must be one the
		// ACTOR may use: an org identity, or a person's own personal one. Explicit rather than left to
		// RLS, because under a CLI service token the scope's owner is the token's MINTER and RLS
		// would admit the minter's personal identities. This also covers a project bound before the
		// design write checked identities.
		const personalAuthorId = personalIdentityAuthor(actor);
		const [identity] = await tx
			.select({ id: cloudIdentities.id, provider: cloudIdentities.provider })
			.from(cloudIdentities)
			.where(actorIdentityWhere(project.cloud_identity_id, orgId, personalAuthorId))
			.limit(1);

		if (!identity) {
			// A service token whose minter could use this identity is told why; anyone else gets the
			// sentence a missing identity always got. The second read is RLS-scoped, so it names
			// nothing the scope could not already see.
			if (personalAuthorId === undefined) {
				const [personal] = await tx
					.select({ id: cloudIdentities.id })
					.from(cloudIdentities)
					.where(eq(cloudIdentities.id, project.cloud_identity_id))
					.limit(1);
				if (personal) {
					throw new JobRefusalError(
						"This project uses a personal cloud account, and a service token can use only the organization's shared cloud accounts. Run it as a signed-in member, or link an organization cloud account to the project.",
					);
				}
			}
			throw new JobRefusalError(
				"Cloud account is not verified. Go to Connectors to verify.",
			);
		}

		// A project on a cloud this deployment does not offer can still be read, checked for drift,
		// given a kubeconfig and destroyed, but nothing new is put on that cloud (#6964): a plan, a
		// deploy, and a build (whose success chains a deploy) are refused with `CloudNotOfferedError`.
		// A destroy plan arrives here as "destroy", so a teardown can still be planned.
		if (jobKind === "plan" || jobKind === "deploy") {
			await assertProjectCloudOffered(tx, projectId);
		}

		// Snapshot the TARGET environment's components (config is environment-scoped).
		const envId = environment.id;
		// The cluster belongs to the FABRIC, not the env: a `dedicated` env resolves to its own 1:1
		// cluster, while a `namespace`/`vcluster` env placed on a shared Fabric resolves to that
		// Fabric's single cluster — it has no env-keyed row of its own. Resolving via the Fabric is
		// what lets the runner receive the EXISTING shared cluster's identity (name/region/cloud
		// identity) to mint keyless access against instead of provisioning a new cluster (#955).
		// Byte-identical for `dedicated` (env↔cluster == env↔Fabric↔cluster). See cluster-for-env.ts.
		const cluster =
			(await resolveServingCluster(tx, projectId, envId)) ?? undefined;
		const clusterAdminsList = cluster
			? await clusterAdminsByCluster(tx, cluster.id)
			: [];
		// Shared env-scoped component read (cluster:"none" — the snapshot uses the serving cluster
		// resolved above, not the env-keyed row). Snapshot-only reads (observability/addons/
		// chart_workloads/iac_sources/classification) stay below.
		const {
			network,
			dns,
			repositories: repos,
			sourceRepos,
			databases,
			caches,
			queues,
			topics,
			topicSubs,
			nosqlTables,
			secrets,
			storageBuckets,
			containerRegistries,
			helmRegistries,
			services,
			// W3 bindings live in the service_bindings child table (JSONB dropped, #1426) — used by
			// the fail-closed gate below and the snapshot wire.
			serviceBindings: bindingsByService,
		} = await readEnvComponents(tx, projectId, envId, { cluster: "none" });

		const [observability] = await tx
			.select()
			.from(projectObservability)
			.where(envScope(projectObservability, projectId, envId))
			.limit(1);
		// Marketplace add-ons enabled for this environment, resolved against the code catalog
		// into runner-facing install specs (chart coords + merged Helm values). The runner
		// renders one ArgoCD Application per spec on DEPLOY; a retired catalog id resolves to
		// null and is skipped.
		const addonRows = await tx
			.select()
			.from(projectAddons)
			.where(
				and(
					envScope(projectAddons, projectId, envId),
					eq(projectAddons.enabled, true),
				),
			);
		// W5 Lane 2: a BYO chart's described workloads carry a user overlay (config/bindings/
		// value_paths). Load them per BYO addon so `resolveByoChartInstall` can compose the static
		// config onto the chart's pristine values. Keyed by projectAddons.id (the workloads' FK).
		const byoAddonIds = addonRows
			.filter((r) => r.source === "byo")
			.map((r) => r.id);
		const workloadsByAddon = new Map<string, ChartWorkloadOverlay[]>();
		if (byoAddonIds.length > 0) {
			const workloadRows = await tx
				.select({
					id: projectChartWorkloads.id,
					addon_id: projectChartWorkloads.addon_id,
					name: projectChartWorkloads.name,
					rendered: projectChartWorkloads.rendered,
					config: projectChartWorkloads.config,
					value_paths: projectChartWorkloads.value_paths,
				})
				.from(projectChartWorkloads)
				.where(
					and(
						envScope(projectChartWorkloads, projectId, envId),
						inArray(projectChartWorkloads.addon_id, byoAddonIds),
					),
				);
			// Chart-workload bindings live in service_bindings too (JSONB dropped, #1426).
			const bindingsByWorkload = await serviceBindingsByOwner(tx, {
				serviceIds: [],
				chartWorkloadIds: workloadRows.map((w) => w.id),
			});
			for (const w of workloadRows) {
				const list = workloadsByAddon.get(w.addon_id) ?? [];
				list.push({
					name: w.name,
					rendered: w.rendered,
					config: w.config,
					bindings: bindingsByWorkload.get(w.id) ?? [],
					value_paths: w.value_paths,
				});
				workloadsByAddon.set(w.addon_id, list);
			}
		}
		// What decides each BYO namespace's admission mode on the runner: the environment's setting
		// and which of its BYO charts have run here (#6541).
		const byoAdmission = byoAdmissionSnapshot(environment.byo_admission_enforce, addonRows);
		const iacEngine = iacEngineSnapshot(environment);
		// #10725: a NEW Hetzner production environment carries its tier, and is refused here, before
		// anything is queued, when every live runner that could claim it predates the key.
		const environmentTier = environmentTierSnapshot({
			provider: identity.provider,
			stage: environment.stage,
			status: environment.status,
			lastDeployedAt: environment.last_deployed_at,
			jobKind,
		});
		if (environmentTier) await assertEnvironmentTierRunner(project.org_id ?? orgId, identity);
		const addons: AddOnInstallSpec[] = addonRows
			.map((r) =>
				// A bring-your-own chart (source='byo') resolves to a git- or OCI-source spec marked
				// `byo` (the customer's chart); a catalog add-on resolves against the code catalog.
				r.source === "byo"
					? resolveByoChartInstall(
							{
								addon_id: r.addon_id,
								mode: r.mode,
								version: r.version,
								chart_repo: r.chart_repo,
								chart_path: r.chart_path,
								namespace: r.namespace,
								values: r.values,
								values_yaml: r.values_yaml,
							},
							workloadsByAddon.get(r.id) ?? [],
						)
					: resolveAddOnInstall({
							addon_id: r.addon_id,
							mode: r.mode,
							version: r.version,
							values: r.values,
							values_yaml: r.values_yaml,
						}),
			)
			.filter((s): s is AddOnInstallSpec => s !== null);

		// Bring-your-own IaC (E3): when the environment has an ENABLED project_iac_sources row,
		// the customer's OpenTofu root module replaces the built-in per-cloud template for this
		// environment (v1 replace mode). The snapshot then carries `iac_source` and the
		// template-model gates below (core placement + network provisioning) are skipped — the
		// component graph is not the source of truth for what gets provisioned. Components and
		// add-ons still ride the snapshot (the UI reads them; the Go side skips ProviderTfvars
		// for a replace-mode job and ignores what it doesn't need).
		// #839: BYO-IaC attaches at the Fabric (one source per Fabric), so resolve the source by the
		// env's Fabric, not the env. `fabric` is null only for a not-yet-linked transitional env → no
		// BYO source (falls back to the template model). For a `dedicated` env this is the same row the
		// old per-env lookup returned.
		const [iacSource] = fabric
			? await tx
					.select()
					.from(projectIacSources)
					.where(
						and(
							eq(projectIacSources.project_id, projectId),
							eq(projectIacSources.fabric_id, fabric.id),
							eq(projectIacSources.enabled, true),
						),
					)
					.limit(1)
			: [];

		// Fail-closed KIND gate: reject any present component whose KIND the target cloud's
		// built-in template can't provision. NO CLOUD REFUSES ANYTHING TODAY — Hetzner was the last
		// and nosql its last entry (#3228, ScyllaDB) — so `blocked.size > 0` is false and this gate
		// does not execute on any real deploy. It stays because the failure it prevents is silent:
		// the snapshot mapper drops an unmappable component and reports SUCCESS without it. Derived
		// from
		// the SAME UNSUPPORTED_KINDS_BY_PROVIDER set the Add-palette hides — a cloud-switch or an
		// AI-composed graph can smuggle a hidden kind past the palette, and the snapshot mapper
		// would then silently drop it (SUCCESS without the component). Skipped in BYO-IaC replace
		// mode (like the placement/network gates below): the customer's module, not the component
		// graph, decides what gets provisioned.
		if (!iacSource) {
			const blocked = new Set<NodeKind>(unsupportedKindsFor(identity.provider));
			if (blocked.size > 0) {
				const present: Array<{ kind: NodeKind; name: string }> = [
					...(network ? [{ kind: "network" as const, name: "network" }] : []),
					...(cluster ? [{ kind: "cluster" as const, name: "cluster" }] : []),
					...(dns?.enabled
						? [{ kind: "dns" as const, name: dns.domain_name ?? "dns" }]
						: []),
					...databases.map((d) => ({
						kind: "database" as const,
						name: d.name,
					})),
					...caches.map((c) => ({ kind: "cache" as const, name: c.name })),
					...queues.map((q) => ({ kind: "queue" as const, name: q.name })),
					...topics.map((t) => ({ kind: "topic" as const, name: t.name })),
					...nosqlTables.map((n) => ({ kind: "nosql" as const, name: n.name })),
					...secrets.map((s) => ({ kind: "secret" as const, name: s.name })),
					...storageBuckets.map((b) => ({
						kind: "bucket" as const,
						name: b.name,
					})),
					...containerRegistries.map((r) => ({
						kind: "registry" as const,
						name: r.name,
					})),
				];
				for (const c of present) {
					if (blocked.has(c.kind)) {
						throw unsupportedKindGateError(c.kind, identity.provider, c.name);
					}
				}
			}

			// W3 fail-closed binding gate: every service binding must reference a backing resource
			// that exists in THIS environment. A dangling {kind,name} would reach the runner and
			// fail to resolve at deploy (no endpoint/secret to inject) — fail loudly here instead of
			// a confusing deploy-time error. Skipped in BYO-IaC replace mode (inside `!iacSource`),
			// where the backing resource may be provisioned by the customer's module, not the graph.
			const dbNames = new Set(databases.map((d) => d.name));
			const cacheNames = new Set(caches.map((c) => c.name));
			const queueNames = new Set(queues.map((q) => q.name));
			const secretNames = new Set(secrets.map((s) => s.name));
			for (const svc of services) {
				for (const b of bindingsByService.get(svc.id) ?? []) {
					const targetExists =
						b.target.kind === "database"
							? dbNames.has(b.target.name)
							: b.target.kind === "cache"
								? cacheNames.has(b.target.name)
								: b.target.kind === "queue"
									? queueNames.has(b.target.name)
									: secretNames.has(b.target.name);
					if (!targetExists) {
						throw new JobRefusalError(
							`Service "${svc.name}" binds to ${b.target.kind} "${b.target.name}", which does not exist in this environment. Add the ${b.target.kind} or remove the binding.`,
						);
					}
				}
			}
		}

		// Hetzner is compute-only: canvas database/cache/queue nodes have no managed cloud
		// service, so they deploy as in-cluster Helm charts (CloudNativePG / Valkey / RabbitMQ).
		// Map them to install specs and append — the runner renders each as an ArgoCD
		// Application via the same generic add-on path (packages/core/argocd). The data-component
		// rows still ride the snapshot for the UI; the Hetzner tofu template ignores them.
		// Fail-closed keyless gate (#1510): a database marked `iam_auth` on a cell that cannot
		// honor it. The canvas disables the toggle with this same reason, but the CLI, an
		// AI-composed graph and legacy rows all reach here without passing the canvas — and the
		// old behaviour was to hand such a database a PASSWORD with no error anywhere.
		for (const db of databases) {
			if (!db.iam_auth) continue;
			const reason = keylessUnavailableReasonForCloud(
				identity.provider,
				dbEngineFamily(db),
			);
			if (reason) throw keylessAuthGateError(db.name, reason);
		}

		// Fail-closed WAF gate (#1841): the DNS component asks for an application WAF on a cloud
		// where Alethia does not provision one. Same reasoning as the keyless gate above — the
		// canvas disables the switch with this same sentence, but the CLI (lib/cli/project-components.ts
		// has `waf_enabled` in its editable allowlist), an AI-composed graph and rows saved before
		// the withdrawal all reach here without passing the canvas.
		//
		// It THROWS rather than clearing the flag, and the message has to name the remedy, because
		// the disabled switch gives the user no way to turn it off by hand: opening the project in
		// the canvas normalizes it into a staged change (use-canvas-store's setGraph) that saving
		// clears.
		if (dns?.waf_enabled) {
			const reason = wafUnavailableReasonForCloud(identity.provider);
			if (reason) {
				throw new JobRefusalError(
					`Web application firewall: ${reason} Open this project in the canvas and save the staged change to turn the WAF switch off, or move the project to a cloud where Alethia provisions one.`,
				);
			}
		}

		// #2568: the cluster cloud's own DNS may refuse the TLD outright. Only reachable when DNS is
		// enabled AND native — a connected provider (Cloudflare) hosts the zone instead, and the
		// cloud's own restriction does not apply.
		//
		// THROWS rather than clearing the domain, like the WAF gate above and for the same reason:
		// silently dropping the zone would deploy a cluster whose ingress resolves nowhere, which is
		// a worse outcome than a refusal that names the remedy.
		// MIRRORS THE EMITTER EXACTLY, INCLUDING zone_id. `hcloud_zone.this` counts on
		// `var.cloud_dns_enabled && var.dns_provider == "native"`, and the runner emits
		// `cloud_dns_enabled = config.DNS.Enabled && config.DNS.ZoneID == ""`
		// (packages/core/cloud/hetzner_provider.go:209). A project that BRINGS a zone id therefore
		// creates no zone at all — the apply never calls zone-create and the 422 is unreachable — so
		// refusing it would block a config that applies cleanly. A gate that reports an emitter has to
		// mirror every one of its conditions, not just the ones that were easy to see.
		//
		// AND ONLY ON THE PATHS THAT CREATE. `buildConfigSnapshot` is shared by planProject,
		// buildProject, provisionProject, destroyProject and queueDriftDetection. Throwing
		// on all five wedges exactly the projects this gate exists for: the `.io`-on-hetzner project
		// that produced #2568 already exists, half-applied, and would hit this on Destroy — leaving a
		// user holding cloud resources they cannot tear down from the console. Teardown and drift must
		// stay reachable for a config that is already broken; refusing to CREATE more of it is the
		// whole point.
		const dnsGateApplies = jobKind === "plan" || jobKind === "deploy";
		if (
			dnsGateApplies &&
			dns?.enabled &&
			!dns.zone_id &&
			(!dns.provider || dns.provider === "native")
		) {
			const reason = dnsZoneUnsupportedReasonForCloud(
				identity.provider,
				dns.domain_name,
			);
			if (reason) {
				throw new JobRefusalError(`DNS: ${reason}`);
			}
		}

		if (identity.provider === "hetzner") {
			// #3588: a node name becomes a Kubernetes object name ONLY here. `db-<name>` /
			// `cache-<name>` / `queue-<name>` / `topic-<name>` / `nosql-<name>` / `registry-<name>`
			// are Applications, CNPG Clusters, Services and the Secrets the runner seeds credentials
			// into, and the runner validates them against the DNS-LABEL charset because they
			// interpolate into `kubectl` through `bash -c`. A name outside it renders a VALID Secret
			// and a VALID Application, both apply, and the StatefulSet then sits at
			// CreateContainerConfigError forever with no credential — the only human in that whole
			// sequence being the one person not told.
			//
			// MIRRORS THE EMITTER: the kinds and their prefixes come from
			// HETZNER_ADDON_ID_PREFIXES, the same constants hetznerDataServicesToAddOns
			// interpolates, so a seventh charted kind is covered the day it ships. `secret` and
			// `chart repo` are absent because they get no id — a secret is one KV entry inside the
			// single project-wide Vault release, not an object of its own.
			//
			// AND ONLY ON THE PATHS THAT CREATE, exactly like the DNS gate above. This lived in
			// project-form.schema.ts first, which was wrong twice over: the schema cannot see the
			// provider, so it refused names that are legal on AWS (a table's name IS
			// `table_name_suffix`, the `for_each` KEY of the DynamoDB module — `Orders.v2` deploys
			// there today), and every write path re-parses the document, so those projects became
			// unsavable rather than merely un-deployable. Worse, the rename the message demanded
			// re-keys that `for_each` and REPLACES the table. Refusing to create more of a broken
			// config is the point; wedging one that already exists is not.
			const nameGateApplies = jobKind === "plan" || jobKind === "deploy";
			if (nameGateApplies) {
				const charted: [HetznerChartedKind, { name: string }[]][] = [
					["databases", databases],
					["caches", caches],
					["queues", queues],
					["topics", topics],
					["tables", nosqlTables],
					["registries", containerRegistries],
				];
				for (const [kind, rows] of charted) {
					for (const row of rows) {
						const problem = hetznerNodeNameProblem(kind, row.name);
						if (problem) {
							throw new JobRefusalError(
								`Component name: ${problem} Rename it in the canvas and save, then deploy again.`,
							);
						}
					}
				}
			}

			// Fail-closed engine gate: the mapper only charts what it supports (a NULL
			// engine_family defaults to postgres), so anything else must throw here rather
			// than be dropped from the deploy silently. Caches/queues need no gate — the
			// mapper charts every row (Valkey/RabbitMQ), whatever engine the row carries.
			const supported = new Set<string>(HETZNER_DB_ENGINES);
			for (const db of databases) {
				if (db.engine_family && !supported.has(db.engine_family)) {
					throw hetznerDbEngineGateError(db.name, db.engine_family);
				}
			}
			addons.push(
				...hetznerDataServicesToAddOns({
					databases,
					caches,
					queues,
					// A `registry` node maps to an in-cluster Harbor release: Hetzner has no
					// registry product, so unlike ECR / Artifact Registry / ACR the kind reaches the
					// cluster as an ArgoCD Application rather than as tofu state (#2397).
					//
					// LIVE since #2431: the runner seeds Harbor's admin password, mints a
					// project-scoped pull robot from an in-cluster Job, and the Talos containerd
					// mirror lets the kubelet reach the registry over the cluster network.
					registries: containerRegistries,
					// A `secret` node maps into the platform's in-cluster Vault: Hetzner sells no
					// secret store, so the kind reaches the cluster as one KV v2 entry rather than
					// as tofu state. The whole list is passed, but it renders ONE release however
					// many secrets there are — a `secret` node is an entry, not a server.
					//
					// LIVE since #2432: the runner applies a Job that initialises, unseals and seeds
					// Vault from inside the cluster, mints a least-privilege ESO token, revokes root,
					// and ESO reads it through the secretstore-hetzner ClusterSecretStore.
					secrets,
					// A `topic` node maps to an in-cluster NATS release. Hetzner sells no pub/sub
					// product, so the kind reaches the cluster as an ArgoCD Application rather than
					// as tofu state — the same route `queue` and `database` already take.
					//
					// A node is one SERVER, not one server-side object: the topics are NATS subjects,
					// exactly as a `queue` node is a RabbitMQ release rather than an AMQP queue. That
					// is why it needs no bootstrap Job of the kind `secret` and `registry` do.
					topics,
					// A `nosql` node maps to an in-cluster ScyllaCluster: Hetzner sells no
					// DynamoDB-shaped product, so the kind reaches the cluster as an ArgoCD
					// Application rather than as tofu state.
					//
					// Same "a node is one SERVER" rule as `topic` above: the ScyllaCluster is the
					// server and the application creates its tables, exactly as a `database` node
					// is a Postgres cluster rather than a schema. Scylla is chosen because the kind
					// is wide-column (partition key + sort key) and Scylla ships Alternator, a
					// DynamoDB-compatible API — so a client written against DynamoDB on AWS works
					// here unchanged (#3228).
					nosqlTables,
				}),
			);
		}

		// ── Config-time compatibility gate (#1218) — WARN, never block ───────
		// Run the compat engine over the cluster's Kubernetes minor + the fully
		// resolved add-on set (incl. Hetzner data-service + BYO charts). The report
		// rides the config snapshot for the UI to surface at design time (#1221/#1222);
		// it NEVER blocks saving — the fail-closed block is the apply gate (#1215).
		// The version judged is the one that will DEPLOY (#5314): an unset cluster_version
		// resolves to the catalog default, exactly as the Go apply gate resolves it — but only
		// on the template path; a BYO-IaC module decides its own version, so there the raw
		// value is kept. The resolved value is judged, never written into the snapshot.
		// An add-on id absent from the matrix → honest `not_evaluable` (non-blocking).
		const compat = evaluate({
			providers: [identity.provider],
			k8sVersion: iacSource
				? (cluster?.cluster_version ?? undefined)
				: cluster
					? resolveK8sVersion(identity.provider, cluster.cluster_version)
					: undefined,
			addons: addons.map((a) => ({ id: a.id })),
		});

		// ── Resolve per-resource placement ("versatile model") ───────────────
		// Each component may carry its own cloud_identity_id/region; NULL inherits
		// the project's primary identity. Resolve every component to a concrete
		// placement and enforce the provisioning gate (mirrors the Go
		// ValidatePlacement): CORE resources must colocate on the primary cloud;
		// PERIPHERY (dns/observability/secrets/registries/storage) may diverge.
		// The ENVIRONMENT's region, as the snapshot's own `region` below: a component with no region of
		// its own lands where its environment does, not where the project's default environment is.
		const core = {
			cloud_provider: identity.provider,
			cloud_identity_id: identity.id,
			region: environment.region ?? project.region,
		};

		const foreignIds = Array.from(
			new Set(
				[
					network?.cloud_identity_id,
					cluster?.cloud_identity_id,
					dns?.cloud_identity_id,
					observability?.cloud_identity_id,
					...databases.map((d) => d.cloud_identity_id),
					...caches.map((c) => c.cloud_identity_id),
					...queues.map((q) => q.cloud_identity_id),
					...topics.map((t) => t.cloud_identity_id),
					...nosqlTables.map((n) => n.cloud_identity_id),
					...secrets.map((s) => s.cloud_identity_id),
					...containerRegistries.map((r) => r.cloud_identity_id),
					...helmRegistries.map((r) => r.cloud_identity_id),
					...storageBuckets.map((b) => b.cloud_identity_id),
				].filter(
					(id): id is string => typeof id === "string" && id !== identity.id,
				),
			),
		);

		const providerById = new Map<string, string>([
			[identity.id, identity.provider],
		]);
		if (foreignIds.length > 0) {
			const rows = await tx
				.select({ id: cloudIdentities.id, provider: cloudIdentities.provider })
				.from(cloudIdentities)
				.where(inArray(cloudIdentities.id, foreignIds));
			for (const r of rows) providerById.set(r.id, r.provider);
		}

		/** Concrete { cloud_provider, cloud_identity_id, region } for a component row (placement.ts). */
		const resolvePlacement = (row?: PlacementRow) =>
			resolveComponentPlacement(core, providerById, row);

		// Gate: CORE resources must stay on the primary cloud identity.
		const coreChecks: Array<{
			type: string;
			name: string;
			cid?: string | null;
		}> = [
			{ type: "network", name: "network", cid: network?.cloud_identity_id },
			{ type: "cluster", name: "cluster", cid: cluster?.cloud_identity_id },
			...databases.map((d) => ({
				type: "database",
				name: d.name,
				cid: d.cloud_identity_id,
			})),
			...caches.map((c) => ({
				type: "cache",
				name: c.name,
				cid: c.cloud_identity_id,
			})),
			...queues.map((q) => ({
				type: "queue",
				name: q.name,
				cid: q.cloud_identity_id,
			})),
			...topics.map((t) => ({
				type: "topic",
				name: t.name,
				cid: t.cloud_identity_id,
			})),
			...nosqlTables.map((n) => ({
				type: "nosql table",
				name: n.name,
				cid: n.cloud_identity_id,
			})),
		];
		// Both template-model gates are skipped in BYO-IaC replace mode (see iacSource above):
		// the customer's module, not the component graph, decides what gets provisioned.
		if (!iacSource) {
			for (const c of coreChecks) {
				if (c.cid && c.cid !== identity.id) {
					throw placementGateError(c.type, c.name);
				}
			}

			if (network?.provision_network === false && !network?.network_id) {
				const netLabel =
					identity.provider === "azure"
						? "VNet"
						: identity.provider === "gcp"
							? "network"
							: "VPC";
				throw new JobRefusalError(
					`Cannot plan: no ${netLabel} selected. Edit the project's network settings or enable network provisioning.`,
				);
			}
		}

		// B1.1: resolve the effective classification (env overrides project per dimension)
		// into the frozen snapshot so the runner can propagate it to cloud resource tags/labels.
		// RLS scopes both reads to the owner's org (we're inside withOwnerScope).
		const [projectClassification, envClassification] = await Promise.all([
			listAssignmentsFor(tx, "project", projectId),
			listAssignmentsFor(tx, "project_environment", envId),
		]);
		const classification = resolveClassificationSnapshot(
			projectClassification,
			envClassification,
		);

		const webhookCaConsumers = normalizeWebhookCaConsumers(
			project.webhook_ca_consumers,
		);

		// #6494: the project's preview namespace prefix, so the runner can report a BYO chart stored
		// in one of its preview namespaces (argocd.ByoPreviewNamespaceConflict). Read whether or not
		// previews are enabled — the prefix is what the attach and preview-save checks hold to.
		const [previewConfig] = await tx
			.select({ namespace_prefix: projectPreviewConfig.namespace_prefix })
			.from(projectPreviewConfig)
			.where(eq(projectPreviewConfig.project_id, projectId))
			.limit(1);

		// #6551: the namespaces the host environment (the `dedicated` env owning this Fabric) uses for
		// its own BYO charts, so the runner can refuse a namespace placement into one. Computed for a
		// `namespace` placement only; with no Fabric it stays absent, and the runner then refuses the
		// deploy rather than assume the host uses none.
		const hostNamespaces =
			environment.placement_mode === "namespace" && fabric
				? await placementHostNamespaces(tx, projectId, fabric.id)
				: null;

		const configSnapshot = {
			// An EXPLICIT PICK of the `projects` row, never `...project` (#1962). A DB-row spread
			// puts every column of the table onto this HMAC-signed snapshot, so the next migration
			// would add a key to it silently — and the runner's decode is now strict, so that key
			// would hard-fail EVERY deploy at runtime with nothing in CI to catch it (the fidelity
			// fixture below is built from a mocked row, not the real table). The pick reproduces the
			// fixture's key set and order exactly, so the frozen bytes and the HMAC input do not
			// move. What it does drop is the three bookkeeping columns the spread also carried in
			// production and the fixture never showed — `estimated_monthly_cost`, `created_at`,
			// `updated_at` — which nothing in either language reads.
			// Adding a column here is now a deliberate act that must be matched by a field on
			// types.ProjectConfig (packages/core/types/project_config.go).
			id: project.id,
			user_id: project.user_id,
			org_id: project.org_id,
			cloud_identity_id: project.cloud_identity_id,
			project_name: project.project_name,
			slug: project.slug,
			// What cloud and cluster objects are named from (projects.resource_name): the slug for a
			// project created since it existed. Emitted only when set, so a project created before
			// freezes the same snapshot bytes as before and any runner decodes it. A job that carries
			// it needs the `project-resource-name` capability, refused to an older runner, never
			// stripped (lib/runners/snapshot-capabilities.ts): that runner would name the objects
			// from the display name instead.
			...(project.resource_name ? { resource_name: project.resource_name } : {}),
			// M1: the ENVIRONMENT's region wins over the project's. Written once, in the position
			// the spread put `region` in, so the emitted key ORDER is unchanged too — under the
			// spread this was `project.region` overwritten in place a few lines down.
			region: environment.region ?? project.region,
			iac_version: project.iac_version,
			// M1: the Go provisioner reads `environment_stage` (frozen wire key) for the
			// tofu state path + the `environment` tfvar — feed it the environment's name.
			environment_stage: environment.name,
			// B1.2: the environment's stable UUID (distinct from the human stage name), emitted
			// by the runner as the `alethia:environment-id` tag so a guarded sweeper can scope
			// destroys to exactly one environment's cloud resources.
			environment_id: environment.id,
			// The environment's TIER, which `environment_stage` above is not (it carries the name). Go
			// `ProjectConfig.EnvironmentTier`: Hetzner builds a NEW production environment with three
			// control-plane nodes (#10725). Emitted only for a plan or deploy of a Hetzner production
			// environment with no cluster to keep (lib/runners/snapshot-capabilities.ts
			// environmentTierSnapshot): an existing cluster keeps its size without it, so every other job
			// freezes the same snapshot bytes as before and any runner decodes it. A job that carries it
			// is refused before it is queued when no live runner reads it (assertEnvironmentTierRunner).
			...(environmentTier ? { environment_tier: environmentTier } : {}),
			// #837 (decoupled env-model): the Fabric (infra unit) this env is PLACED onto, and how.
			// The per-Fabric tofu state is keyed on `fabric_id` — a UUID, regex-validated before it
			// reaches an object key — and it is keyed HERE, in TypeScript: `stateKeyForJob`
			// (lib/storage/tofu-state.ts), called by the state-token mint route
			// (app/api/jobs/[id]/state-token/route.ts). The runner never chooses the state key. Only
			// a SHARED placement keys on the Fabric; `dedicated` (and any snapshot predating these
			// fields) keys on `environment_id`, so its state path is byte-identical to the
			// pre-Fabric scheme and no state object is orphaned. The #838 provisioner does set the
			// ArgoCD Application destination from `placement_mode` + `namespace`.
			// `fabric_name` is NOT part of any of that: nothing in Go reads it (see
			// consoleOnlySnapshotKeys in apps/runner/internal/agent/runner.go). It is emitted for
			// forensics only, falling back to the env name for not-yet-linked transitional rows.
			// `namespace` is null for `dedicated` (the env owns the whole Fabric).
			fabric_id: fabric?.id ?? null,
			fabric_name: fabric?.name ?? environment.name,
			placement_mode: environment.placement_mode,
			namespace,
			provider: identity.provider,
			// B1.1: frozen per-dimension classification map ({ dimension_key: value_slug[] }),
			// environment overriding project per dimension. See ClassificationSnapshot.
			classification,
			network: {
				...resolvePlacement(network),
				provision_network: network?.provision_network ?? true,
				cidr_block: network?.cidr_block ?? "10.0.0.0/16",
				network_id: network?.network_id,
				single_nat_gateway: network?.single_nat_gateway ?? true,
				// Brownfield subnet selection (#1352) — emit ONLY when non-empty so the key is
				// absent (not null/[]) when unset, keeping the byte-locked config-snapshot
				// fixtures green and preserving auto-discover as the default.
				...(network?.subnet_ids?.length
					? { subnet_ids: network.subnet_ids }
					: {}),
			},
			cluster: {
				...resolvePlacement(cluster),
				cluster_version: cluster?.cluster_version,
				// Provisioned cluster name/endpoint (set after the first deploy) — lets a
				// day-2 drift job acquire kubeconfig to inspect add-on health + security.
				cluster_name: cluster?.cluster_name ?? null,
				cluster_endpoint: cluster?.cluster_endpoint ?? null,
				instance_types: cluster?.instance_types ?? [],
				// The cloud-indifferent size (#5267). Go resolves it to the nearest catalog SKU when
				// instance_types is empty (packages/core/cloud/resolve.go), and nothing carried it here
				// — the canvas edited it, the card showed it, and the deploy ignored it. Emitted ONLY
				// when set, like network.subnet_ids: Go reads a pointer, so an absent key means unset
				// and the byte-locked snapshot fixtures stay green.
				...(cluster?.node_size ? { node_size: cluster.node_size } : {}),
				// The node pool's purchase option (#5266). Emitted ONLY when set, like node_size: Go reads
				// it `omitempty`, an absent key means "the template default" (ON_DEMAND), and the
				// byte-locked snapshot fixtures stay green for every cluster that never set it.
				...(cluster?.capacity_type ? { capacity_type: cluster.capacity_type } : {}),
				node_min_size: cluster?.node_min_size ?? 2,
				node_max_size: cluster?.node_max_size ?? 5,
				node_desired_size: cluster?.node_desired_size ?? 2,
				node_disk_size_gb: cluster?.node_disk_size_gb ?? null,
				cluster_admins: clusterAdminsList,
				provider_config: cluster?.provider_config ?? {},
			},
			dns: {
				...resolvePlacement(dns),
				enabled: dns?.enabled ?? false,
				// Pluggable DNS provider slug ("" / "native" = cloud-native).
				provider: dns?.provider ?? "",
				zone_id: dns?.zone_id,
				domain_name: dns?.domain_name,
				// The canvas's two DNS switches (#1810). Emitted ONLY when on, like
				// network.subnet_ids above: the runner reads them `omitempty`, so an absent
				// key means off and the byte-locked snapshot fixtures stay green. Leaving
				// them out of this hand-enumeration is what dropped them on every cloud.
				...(dns?.managed_certificate ? { managed_certificate: true } : {}),
				...(dns?.waf_enabled ? { waf_enabled: true } : {}),
				provider_config: dns?.provider_config ?? {},
			},
			observability: {
				...resolvePlacement(observability),
				enabled: observability?.enabled ?? false,
				provider: observability?.provider ?? "",
				provider_config: observability?.provider_config ?? {},
			},
			repositories: {
				apps_destination_repo: repos?.apps_destination_repo,
				// Per-tier Kustomize overlay (#1767) — emit ONLY when set, so the key is
				// absent (not null/"") when unset. The runner reads `apps_path,omitempty`
				// and renders `path: '.'` for an absent key, which is byte-identical to
				// every deploy made before this field existed.
				...(repos?.apps_path ? { apps_path: repos.apps_path } : {}),
			},
			// Scanned source repos + detected services — the runner generates app
			// manifests from these into an empty GitOps repo at deploy time.
			source_repos: sourceRepos.map((r) => ({
				repo_url: r.repo_url,
				ref: r.ref ?? undefined,
				scan_path: r.scan_path,
				services: r.services ?? [],
			})),
			// EXPLICIT PICKS, never `...row` (#1974) — the component-list half of the `...project`
			// fix above. `readEnvComponents` is a bare `SELECT *`, so a spread put every column of
			// every `project_*` table onto this HMAC-signed snapshot: eight bookkeeping columns
			// (`id`, `project_id`, `environment_id`, `status`, `status_message`,
			// `estimated_monthly_cost`, `created_at`, `updated_at`) plus the write-back columns
			// `finalizeDeployment` fills in AFTER a deploy (`endpoint`, `reader_endpoint`,
			// `provider_outputs`) — none of which any runner reads.
			//
			// Each pick below is the json-tag set of the matching struct in
			// packages/core/types/project_config.go, and nothing else. That is what lets the
			// runner's strict decode cover these subtrees at all: `dbRowSpreadSnapshotKeys` used
			// to delete all ten from the unknown-key probe because a spread guaranteed unknown
			// keys. It is gone, so ADDING a key here now requires a matching field on the Go
			// struct, and the next `project_*` migration reds a PR instead of a deploy.
			//
			// Deliberate drops that are NOT bookkeeping, so that nobody "restores" them:
			//  · `databases.storage_gb`/`replicas`, `caches.storage_gb`, `queues.storage_gb` —
			//    Hetzner-only knobs, already read at snapshot-build time by
			//    hetznerDataServicesToAddOns() above and baked into `addons[]` Helm values. They
			//    reach the runner by that route; the component array was never the carrier.
			//  · `container_registries.repository_url` — has no writer anywhere in the repo; the
			//    runner resolves registry URLs from the tofu output map at BUILD time instead.
			//  · `nosql_tables.provider_config` — no producer and no consumer. Nothing writes it
			//    (no inspector field, no CLI field) and nosql does not route through
			//    mergeProviderConfig, which only databases, cluster and DNS use.
			//    (`caches.allowed_cidr_blocks` and `nosql_tables.global_replicas` were members
			//    of this class — collected but unmodelled — until #1981/#1982 gave each a Go
			//    field and a carrier; both are picked below.)
			databases: databases.map((d) => ({
				name: d.name,
				engine: d.engine,
				engine_family: d.engine_family,
				engine_version: d.engine_version,
				instance_class: d.instance_class,
				min_capacity: d.min_capacity,
				max_capacity: d.max_capacity,
				port: d.port,
				backup_retention_days: d.backup_retention_days,
				iam_auth: d.iam_auth,
				provider_config: d.provider_config,
				...resolvePlacement(d),
			})),
			caches: caches.map((c) => ({
				name: c.name,
				engine: c.engine,
				engine_version: c.engine_version,
				node_type: c.node_type,
				memory_gb: c.memory_gb,
				num_cache_nodes: c.num_cache_nodes,
				multi_az: c.multi_az,
				allowed_cidr_blocks: c.allowed_cidr_blocks,
				provider_config: c.provider_config,
				...resolvePlacement(c),
			})),
			queues: queues.map((q) => ({
				name: q.name,
				ordered: q.ordered,
				visibility_timeout: q.visibility_timeout,
				message_retention: q.message_retention,
				provider_config: q.provider_config,
				...resolvePlacement(q),
			})),
			topics: topics.map((t) => ({
				name: t.name,
				provider_config: t.provider_config,
				...resolvePlacement(t),
				subscriptions: topicSubs.get(t.id) ?? [],
			})),
			nosql_tables: nosqlTables.map((n) => {
				const placement = resolvePlacement(n);
				return {
					name: n.name,
					partition_key: n.partition_key,
					partition_key_type: n.partition_key_type,
					sort_key: n.sort_key,
					sort_key_type: n.sort_key_type,
					table_type: n.table_type,
					// The mode the table GETS on its cloud, not the stored one (#4320): Azure rows saved
					// as `provisioned` before Cosmos went serverless-only snapshot as `on_demand`, so the
					// snapshot and the config diff stop recording a billing mode nothing ever built.
					capacity_mode: effectiveCapacityModeForCloud(placement.cloud_provider, n.capacity_mode),
					point_in_time_recovery: n.point_in_time_recovery,
					global_replicas: n.global_replicas,
					provider_config: n.provider_config,
					...placement,
				};
			}),
			secrets: secrets.map((s) => ({
				name: s.name,
				generate: s.generate,
				length: s.length,
				special_chars: s.special_chars,
				provider: s.provider,
				provider_config: s.provider_config,
				...resolvePlacement(s),
			})),
			container_registries: containerRegistries.map((r) => ({
				name: r.name,
				provider: r.provider,
				immutable_tags: r.immutable_tags,
				vulnerability_scanning: r.vulnerability_scanning,
				provider_config: r.provider_config,
				...resolvePlacement(r),
			})),
			helm_registries: helmRegistries.map((r) => ({
				name: r.name,
				provider: r.provider,
				provider_config: r.provider_config,
				...resolvePlacement(r),
			})),
			storage_buckets: storageBuckets.map((b) => ({
				name: b.name,
				versioning: b.versioning,
				encryption_enabled: b.encryption_enabled,
				public_access: b.public_access,
				cors_origins: b.cors_origins,
				provider_config: b.provider_config,
				...resolvePlacement(b),
			})),
			// W1 — first-class application workloads (the customer's own code). The runner renders
			// each into k8s manifests; image build/push (from source when kind==="repo") is W2.
			// `resolved_image` is the one write-back column that MUST stay on the wire: the manifest
			// renderer substitutes it for the workload image, so dropping it sends every
			// repo-sourced deploy back to `:latest` (W2 #591). It is absent from the committed
			// w1_services.json only because that fixture's mocked rows lack the column.
			services: services.map((s) => ({
				name: s.name,
				type: s.type,
				source: s.source,
				build: s.build,
				env: s.env,
				bindings: bindingsByService.get(s.id) ?? [],
				ports: s.ports,
				replicas: s.replicas,
				resources: s.resources,
				probe: s.probe,
				// The design contract's stored fields (#10798), under the Go json names; a NULL column is
				// omitted, as Go's `omitempty` writes it, so a service that sets none freezes the same bytes.
				...serviceContractFields(s),
				// `public` only where it differs from the legacy rule (public iff the environment has a
				// domain) and `hostname` only when set (#10685), so an environment nobody changed freezes
				// the same bytes; a snapshot that carries either needs the `service-exposure` runner.
				...snapshotServiceExposure(s, dns?.domain_name),
				resolved_image: s.resolved_image,
				...resolvePlacement(s),
			})),
			// Marketplace add-ons (resolved install specs) — the runner renders each as an
			// ArgoCD Helm Application after the cluster + ArgoCD are up.
			addons,
			// #4990: the project-level webhook-CA marker (KServe from the AI Workloads starter).
			// The runner reads it into the same fact `requiresCertManager` feeds, so cert-manager
			// installs issuer-free with no domain. Emitted ONLY when non-empty — mirroring the Go
			// `omitempty` — so every existing project's frozen snapshot bytes (and the T2
			// fidelity fixtures) are unchanged.
			...(webhookCaConsumers.length > 0
				? { webhook_ca_consumers: webhookCaConsumers }
				: {}),
			// #6494: emitted ONLY when the project has a preview configuration — mirroring the Go
			// `omitempty`, and absent meaning "no preview namespaces" there — so a project without one
			// freezes the same snapshot bytes (and the T2 fidelity fixtures) as before.
			...(previewConfig?.namespace_prefix
				? { preview_namespace_prefix: previewConfig.namespace_prefix }
				: {}),
			// #6551: emitted for a `namespace` placement only (an EMPTY list is "computed, none"), so
			// every other environment freezes the same snapshot bytes as before.
			...(hostNamespaces ? { placement_host_namespaces: hostNamespaces } : {}),
			// #6541: emitted only when the environment has a BYO chart, so every other environment
			// freezes the same snapshot bytes as before. See lib/addons/byo-admission.ts.
			...(byoAdmission ? { byo_admission: byoAdmission } : {}),
			// IAC-P2 (#9062): the environment's OpenTofu pin and ratchet, which the runner's resolver
			// reads (docs/design/iac-engine-selection.md §2.1). Emitted only when the environment has
			// either, and only once the key is live (lib/runners/snapshot-capabilities.ts): a job that
			// carries it needs the `iac-engine-select` capability, so every other environment freezes
			// the same snapshot bytes as before and is served to any runner.
			...(iacEngine ? { iac_engine: iacEngine } : {}),
			// Config-time compatibility report (#1218) — non-blocking; the UI surfaces
			// its warnings (cluster inspector / add-on config sheet #1221, canvas chip #1222).
			compat,
			// Bring-your-own IaC (E3, replace mode): when present, the runner clones this repo at
			// the PINNED commit_sha (never the moving ref — TOCTOU protection) and runs the
			// customer's root module instead of the built-in template. Absent for template envs.
			// A DESTROY job pins the commit that CREATED the live state (deployed_commit_sha), not
			// a newer unpinned re-scan — `tofu destroy` must run the module that actually applied.
			...(iacSource
				? {
						iac_source: {
							repo_url: iacSource.repo_url,
							ref: iacSource.ref ?? undefined,
							path: iacSource.path,
							commit_sha:
								jobKind === "destroy"
									? (iacSource.deployed_commit_sha ?? iacSource.commit_sha)
									: iacSource.commit_sha,
							var_values: iacSource.var_values ?? {},
						},
					}
				: {}),
			// Token is fetched at runtime by the runner via POST /api/jobs/[id]/git-token.
			git_access_token: "",
		};

		return {
			project,
			identity,
			environment,
			configSnapshot,
			iacSource: iacSource ?? null,
		};
	});
}

/**
 * Refuses a plan or a deploy whose connected cloud role is SHOWN to lack the current connector
 * permission set (lib/cloud-providers/permissions), before anything is queued or spent. A role made by
 * an older setup script once passed "Connection verified" and a clean plan, then failed every IAM
 * policy create mid-apply and left a half-built cluster. Skipped for a bring-your-own IaC source,
 * whose modules need their own permissions, not Alethia's template set. A deploy also checks the
 * account set-up the template's cluster needs (Alibaba: ACK's service roles).
 */
async function assertConnectorPermissionsCurrent(
	identity: { id: string; provider: CloudProvider },
	iacSource: typeof projectIacSources.$inferSelect | null,
	kind: "plan" | "deploy" = "plan",
): Promise<void> {
	if (iacSource) return;
	const refusal = await connectorPermissionRefusalForIdentityId(identity.id, identity.provider, { kind });
	if (refusal) throw new JobRefusalError(refusal);
}

/**
 * Refuses a plan or deploy of a NEW Hetzner production environment before it is queued when runners
 * that could claim it are live and none reads `environment_tier` (#10725): such a runner would fail the
 * job's strict decode, and served without the key it would build one control-plane node for good. The
 * sentence names the runner update (lib/runners/snapshot-capabilities.ts environmentTierQueueRefusal).
 * Read with the service connection: the pool includes Alethia's managed runners, which no org's scope
 * can see; only counts leave this function.
 */
async function assertEnvironmentTierRunner(orgId: string, identity: { id: string; provider: CloudProvider }): Promise<void> {
	const pool = await readLiveRunnerPool(getServiceDb(), {
		orgId,
		cloudIdentityId: identity.id,
		provider: identity.provider,
		capability: RUNNER_CAPABILITY_ENVIRONMENT_TIER,
	});
	const refusal = environmentTierQueueRefusal(pool);
	if (refusal) throw new JobRefusalError(refusal);
}

/**
 * Queue gate for BYO-IaC environments: when an enabled IaC source exists, the job may only
 * queue if the feature flag is on (defense in depth — a row can predate a flag flip). PLAN and
 * DEPLOY additionally require a fresh scan that pinned the commit to apply. DESTROY does NOT —
 * it tears down the live state created by the last successful DEPLOY, so it gates on
 * `deployed_commit_sha` (the commit that CREATED the state) instead: a failed re-scan clears
 * `commit_sha` but must never trap deployed infra. Template envs (no row) pass through untouched.
 */
function assertIacSourceQueueable(
	iacSource: typeof projectIacSources.$inferSelect | null,
	kind: "plan" | "deploy" | "destroy",
): void {
	if (!iacSource) return;
	if (!isByoIacEnabled()) {
		throw new JobRefusalError(
			"This environment has a bring-your-own IaC source attached, but the feature is disabled " +
				"on this instance — set ALETHIA_BYO_IAC_ENABLED=true, or detach the IaC source.",
		);
	}
	if (kind === "destroy") {
		// Destroy needs the module commit that created the state, not a clean re-scan.
		if (!iacSource.deployed_commit_sha) {
			throw new JobRefusalError(
				"This environment has no deployed IaC state to destroy — deploy the attached IaC " +
					"source first (destroy tears down the exact commit that was applied).",
			);
		}
		return;
	}
	if (iacSource.scan_status !== "done" || !iacSource.commit_sha) {
		throw new JobRefusalError(
			"The attached IaC source hasn't passed a scan yet — run the IaC scan first (it pins the " +
				"exact commit that will be applied) before planning or deploying this environment.",
		);
	}
}

/**
 * Queue gate for GitOps add-on delivery (#6599): a deploy that would push a GitOps-mode add-on's
 * manifest into an apps repo the job owner's token cannot push to (any provider but GitHub, for
 * now) is refused before it is queued, naming the add-ons to switch to Managed delivery. The same
 * choice is refused when the mode is picked (enableAddon); this catches an apps repo that moved off
 * GitHub after its add-ons were set to GitOps.
 */
function assertGitopsDeliveryQueueable(snapshot: GitopsDeploySnapshot): void {
	const refusal = gitopsDeployRefusal(snapshot);
	if (refusal) throw new JobRefusalError(refusal);
}

/**
 * Resolves a provisioning job's deploy destination in the decoupled env-model (#837): the target
 * environment (the explicitly-passed one, verified to belong to the project, else the project's
 * default), the Fabric (infra unit) it is placed onto, and the effective Kubernetes namespace.
 * `dedicated` placements own their Fabric 1:1 → `namespace = null` (the legacy env=cluster
 * behaviour); `namespace`/`vcluster` placements resolve to the env's explicit `namespace`, else a
 * slug of its name. `fabric` is null only for transitional rows the seam backfill has not linked yet.
 */
async function resolveTargetEnvironment(
	tx: Parameters<Parameters<typeof withActorScope>[1]>[0],
	projectId: string,
	environmentId?: string | null,
): Promise<{
	environment: ProjectEnvironment;
	fabric: ProjectFabric | null;
	namespace: string | null;
}> {
	let environment: ProjectEnvironment | undefined;
	if (environmentId) {
		[environment] = await tx
			.select()
			.from(projectEnvironments)
			.where(
				and(
					eq(projectEnvironments.id, environmentId),
					eq(projectEnvironments.project_id, projectId),
				),
			)
			.limit(1);
		if (!environment) throw new Error("Environment not found for this project");
	} else {
		[environment] = await tx
			.select()
			.from(projectEnvironments)
			.where(
				and(
					eq(projectEnvironments.project_id, projectId),
					eq(projectEnvironments.is_default, true),
				),
			)
			.limit(1);
		if (!environment) throw new Error("Project has no default environment");
	}

	// The Fabric (infra unit) this env is placed onto. NULL only for transitional rows the seam
	// backfill has not linked yet — the caller treats that as its own dedicated Fabric (back-compat).
	let fabric: ProjectFabric | null = null;
	if (environment.fabric_id) {
		const [row] = await tx
			.select()
			.from(projectFabrics)
			.where(
				and(
					eq(projectFabrics.id, environment.fabric_id),
					eq(projectFabrics.project_id, projectId),
				),
			)
			.limit(1);
		// Strip the at-rest talosconfig credential (#1389): placement resolution needs the Fabric's
		// identity/region/status, never its admin credential. Nulling it here keeps the EncryptedSecret
		// envelope out of any downstream config_snapshot/response (the scrub denylist keys on `talosconfig`,
		// which would NOT match the `talos_admin_config` column name). The credential is read only via the
		// authenticated /jobs/[id]/talosconfig claim route.
		fabric = row ? { ...row, talos_admin_config: null } : null;
	}

	// Effective ArgoCD destination namespace. `dedicated` owns the whole Fabric → no namespace
	// (legacy behaviour); shared placements use the env's explicit namespace, else a DNS-1123 slug
	// of its name.
	//
	// The environment id is the fallback, and it is not decorative: `slugify` used to be able to
	// return "" here and the result went straight into the ArgoCD destination unchecked, which
	// renders `namespace: ` and applies into whatever ArgoCD defaults to. Env names created from
	// now on are validated to slug to something (lib/validations/names.ts), but rows that predate
	// that validation are still in the table — and a uuid is itself a valid DNS-1123 label, so the
	// fallback is a legal namespace rather than another guess.
	const namespace =
		environment.placement_mode === "dedicated"
			? null
			: (environment.namespace ?? slugify(environment.name, environment.id));

	return { environment, fabric, namespace };
}

/**
 * Routes an enqueue path's env→QUEUED write through the CAS (lib/db/env-status.ts). Throws — rolling
 * back the enclosing withOwnerScope tx, including the just-inserted job — if the env isn't in a legal
 * from-state, so a synchronous user action never queues an orphan job against an in-flight or
 * torn-down env. (Runner status callbacks, by contrast, never throw on a lost race; see env-status.ts.)
 */
async function enqueueEnvTransition(
	tx: Tx,
	envId: string,
	context: EnvTransitionContext,
	jobId: string,
	meta: { orgId: string; projectId: string },
): Promise<void> {
	const moved = await transitionEnv(tx, envId, context, jobId, meta);
	// Typed, so POST /api/jobs answers 409 (a state conflict) rather than 500 (#5090).
	if (!moved) throw new EnvStateConflictError(context, envId);
}

/**
 * What a `try*` job action answers: the queued job(s), or a refusal to render.
 *
 * The success arm is the wrapped action's own result with `ok: true` added, so a caller that used
 * `jobId` (or `jobs`) keeps reading the same field after narrowing.
 */
export type QueueJobResult<T extends object> = ({ ok: true } & T) | ProjectRefusal;

/**
 * Runs a job-queueing action and returns a refusal the user can act on as a VALUE.
 *
 * These types are refusals, each already written as a sentence for a person:
 *   · `ApplyAuthorizationError` — the apply or destroy was not authorized for this caller
 *     (lib/approvals/types.ts): a credential that needs a person's approval presented none, or one
 *     that does not cover this job;
 *   · `PlanBindingError` — a deploy named no current reviewed plan (lib/approvals/plan-binding.ts);
 *   · `CloudNotOfferedError` — a plan or deploy of a project whose cloud this deployment does not
 *     offer (lib/cloud-providers/availability.ts);
 *   · {@link JobRefusalError} — the deploy-time gates (no cloud account, a dangling binding, a WAF
 *     the cloud cannot provide, a Hetzner node name, no network selected, an unscanned IaC source…);
 *   · `EnvStateConflictError` — a job is already in flight on the environment; the same request
 *     succeeds once it settles (the CLI route answers it 409 for the same reason);
 *   · `UsageLimitError` — the plan's hard usage cap or the free daily job quota, both naming the
 *     way out (wait, or upgrade);
 *   · `FabricHasLiveTenantsError` — a destroy that would orphan tenants, naming them.
 * Everything else rethrows: an unexpected failure is not advice, and its redaction is correct.
 */
async function refusalAsValue<T extends object>(
	run: () => Promise<T>,
): Promise<QueueJobResult<T>> {
	try {
		return { ok: true, ...(await run()) };
	} catch (err) {
		if (
			err instanceof ApplyAuthorizationError ||
			err instanceof PlanBindingError ||
			err instanceof CloudNotOfferedError ||
			err instanceof JobRefusalError ||
			err instanceof EnvStateConflictError ||
			err instanceof UsageLimitError ||
			err instanceof FabricHasLiveTenantsError
		) {
			return { ok: false, error: err.message };
		}
		throw err;
	}
}

/**
 * An approval key as the agent's approval card sends it: `threadId:toolCallId` of the tool call
 * that proposed the operation (#5797). Bounded, because it is client input to a POST-addressable
 * action; what is stored is a fixed-length digest of it, never the text.
 */
const approvalKeySchema = z.string().min(1).max(512);

/** The two operations an approval can queue; each hashes its keys into its own namespace. */
type ApprovalOperation = "plan" | "deploy";

/**
 * Where an approval key is looked up and enforced: the actor's org, the project and the actor
 * themselves, plus the stored digest. Every lookup carries all four, so a key — which the client
 * chooses — can only ever resolve to a job THIS person queued in THIS project of THIS org.
 */
interface ApprovalKeyScope {
	orgId: string;
	projectId: string;
	userId: string;
	storedKey: string;
}

/**
 * Builds the {@link ApprovalKeyScope} for an approval key, or null when no key was passed (every
 * caller but the approval card). The stored form is SHA-256 over the operation and the key, so a
 * plan approval and a deploy approval can never resolve to each other's job, and a thread id never
 * sits in plain text on a job row other org members can list. A malformed key is a refusal.
 */
function approvalKeyScope(
	operation: ApprovalOperation,
	key: string | null | undefined,
	scope: { orgId: string; projectId: string; userId: string },
): ApprovalKeyScope | null {
	if (key === undefined || key === null) return null;
	const parsed = approvalKeySchema.safeParse(key);
	if (!parsed.success) {
		throw new JobRefusalError(
			"This approval's key is malformed — reload the conversation and approve again.",
		);
	}
	const storedKey = createHash("sha256")
		.update(`${operation}\n${parsed.data}`)
		.digest("hex");
	return { ...scope, storedKey };
}

/**
 * The job an approval already queued, if any — matched on org, project, user AND key (the shape of
 * `uq_jobs_idempotency_key`), never on the key alone.
 */
async function findApprovedJob(
	tx: Tx,
	key: ApprovalKeyScope,
): Promise<{ id: string; job_type: Job["job_type"] } | undefined> {
	const [row] = await tx
		.select({ id: jobs.id, job_type: jobs.job_type })
		.from(jobs)
		.where(
			and(
				eq(jobs.org_id, key.orgId),
				eq(jobs.project_id, key.projectId),
				eq(jobs.user_id, key.userId), // authz-scope-ok: narrows a dedupe key to the actor's own job; the PDP authorized first
				eq(jobs.idempotency_key, key.storedKey),
			),
		)
		.limit(1);
	return row;
}

/**
 * Inserts a job. Without a key it is the plain insert every enqueue path always made. With one it
 * is at most once per key: `ON CONFLICT … DO NOTHING` on `uq_jobs_idempotency_key`, then — when
 * nothing was inserted — the existing row is read back in the SAME transaction. A concurrent call
 * with the same key blocks on the unique index until the first commits, so its read-back sees the
 * committed row. `created: false` means nothing was written and the caller must not move the
 * environment or write an audit row for it.
 */
async function insertJobOnce(
	tx: Tx,
	values: NewJob,
	key: ApprovalKeyScope | null,
): Promise<{ id: string; jobType: Job["job_type"]; created: boolean }> {
	if (!key) {
		const [job] = await tx
			.insert(jobs)
			.values(values)
			.returning({ id: jobs.id });
		return { id: job.id, jobType: values.job_type, created: true };
	}
	const [job] = await tx
		.insert(jobs)
		.values({ ...values, idempotency_key: key.storedKey })
		.onConflictDoNothing({
			target: [jobs.org_id, jobs.project_id, jobs.user_id, jobs.idempotency_key],
			where: sql`idempotency_key IS NOT NULL`,
		})
		.returning({ id: jobs.id });
	if (job) return { id: job.id, jobType: values.job_type, created: true };
	const existing = await findApprovedJob(tx, key);
	// Unreachable while the index and this lookup agree on their columns; a loud failure if not.
	if (!existing) throw new Error("approval key conflicted but matched no job");
	return { id: existing.id, jobType: existing.job_type, created: false };
}

/**
 * The job an approval of `operation` on `projectId` already queued, for the approval card to show
 * on a re-render instead of an active Approve (#5797). Authorized as a project read, and scoped to
 * the caller's org and the caller themselves, so a key resolves to nothing but the caller's own job.
 */
export async function getApprovedJob(
	projectId: string,
	operation: "plan_project" | "provision_project",
	approvalKey: string,
): Promise<{ jobId: string } | null> {
	const actor = await authorize("view", { type: "project", id: projectId });
	const op = z.enum(["plan_project", "provision_project"]).parse(operation);
	if (!approvalKeySchema.safeParse(approvalKey).success) return null;
	const key = approvalKeyScope(op === "plan_project" ? "plan" : "deploy", approvalKey, {
		orgId: actor.orgId,
		projectId,
		userId: actor.userId,
	});
	if (!key) return null;
	const row = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		findApprovedJob(tx, key),
	);
	return row ? { jobId: row.id } : null;
}

/**
 * {@link planProject} for the console: the same authorization, gates and job, with a refusal the
 * user can act on RETURNED rather than thrown (#5445). `planProject` itself keeps throwing — `POST
 * /api/jobs` relies on that, and a route handler's message is not redacted.
 */
export async function tryPlanProject(
	...args: Parameters<typeof planProject>
): Promise<QueueJobResult<Awaited<ReturnType<typeof planProject>>>> {
	return refusalAsValue(() => planProject(...args));
}

/** {@link provisionProject} for the console — a refusal is returned, not thrown (see {@link tryPlanProject}). */
export async function tryProvisionProject(
	...args: Parameters<typeof provisionProject>
): Promise<QueueJobResult<Awaited<ReturnType<typeof provisionProject>>>> {
	return refusalAsValue(() => provisionProject(...args));
}

/** {@link destroyProject} for the console — a refusal is returned, not thrown (see {@link tryPlanProject}). */
export async function tryDestroyProject(
	...args: Parameters<typeof destroyProject>
): Promise<QueueJobResult<Awaited<ReturnType<typeof destroyProject>>>> {
	return refusalAsValue(() => destroyProject(...args));
}

/** {@link queueDriftDetection} for the console — a refusal is returned, not thrown (see {@link tryPlanProject}). */
export async function tryQueueDriftDetection(
	...args: Parameters<typeof queueDriftDetection>
): Promise<QueueJobResult<Awaited<ReturnType<typeof queueDriftDetection>>>> {
	return refusalAsValue(() => queueDriftDetection(...args));
}

/** Options for {@link planProject}. */
export interface PlanProjectOptions {
	/**
	 * Plan a teardown of the environment (`tofu plan -destroy`) instead of an apply (#7455). The PLAN
	 * is marked `destroy_plan`, built from the snapshot a DESTROY would use, and its saved plan is
	 * what a DESTROY approved against it tears down (lib/approvals/plan-binding.ts). Nothing is
	 * destroyed by the plan itself.
	 */
	destroy?: boolean;
}

/**
 * Queues a PLAN job for the project's target environment. `approvalKey` (the agent's approval card
 * passes `threadId:toolCallId`, #5797) makes it at most once per key: a repeated call returns the
 * job the key already queued — before any gate runs, and without queuing another. With
 * `options.destroy` the plan is a destroy-mode plan.
 */
export async function planProject(
	projectId: string,
	runnerId?: string | null,
	environmentId?: string | null,
	approvalKey?: string | null,
	options: PlanProjectOptions = {},
) {
	const destroyPlan = options.destroy === true;
	// Recorded AFTER the job exists (DECISIONS A-33): `authorize()` wrote "planned" before any gate ran,
	// so a refused plan still read as one. A denial is still recorded here, by the PDP.
	const actor = await authorizeDeferred("plan", { type: "project", id: projectId });
	// Defense-in-depth: a client-supplied assigned runner must belong to the
	// caller's org (claim_next_job blocks the execution, this blocks the enqueue).
	if (runnerId) await assertRunnerInOrg(getServiceDb(), runnerId, actor.orgId);
	const key = approvalKeyScope("plan", approvalKey, {
		orgId: actor.orgId,
		projectId,
		userId: actor.userId,
	});
	if (key) {
		// Already approved: answer with that job. Ahead of the usage and quota gates on purpose —
		// a repeat of a queued approval spends nothing, so it must not be refused as if it would.
		const existing = await withScope(
			{ ownerId: actor.userId, orgId: actor.orgId },
			(tx) => findApprovedJob(tx, key),
		);
		if (existing) return { jobId: existing.id };
	}
	await assertUsageAllowed(actor.orgId);
	await assertJobQuotaAllowed(actor.orgId);
	const owner = actor.userId;
	// A destroy plan is built from the snapshot a DESTROY of this environment builds, so the teardown
	// it plans is the one the destroy would run.
	const { identity, environment, configSnapshot, iacSource } =
		await buildConfigSnapshot(
			actor,
			projectId,
			environmentId,
			destroyPlan ? "destroy" : "plan",
		);
	assertIacSourceQueueable(iacSource, "plan");
	// A destroy plan tears down what exists; refusing it over a missing create permission would strand it.
	if (!destroyPlan) await assertConnectorPermissionsCurrent(identity, iacSource);
	// A promotion deploys this plan's own snapshot (promotions/lifecycle.ts), so a plan whose deploy
	// would push a GitOps add-on to a read-only apps repo is refused here, before anyone approves it.
	// A destroy plan is never deployed, so the delivery gate does not apply to it.
	if (!destroyPlan) assertGitopsDeliveryQueueable(configSnapshot);

	const result = await withScope(
		{ ownerId: owner, orgId: actor.orgId },
		async (tx) => {
			const job = await insertJobOnce(
				tx,
				signedJob({
					user_id: owner,
					org_id: actor.orgId,
					project_id: projectId,
					environment_id: environment.id,
					cloud_identity_id: identity.id,
					initiated_by: "user",
					job_type: "PLAN",
					destroy_plan: destroyPlan,
					config_snapshot: configSnapshot,
					// What a deploy of this plan compares against to know the plan is still current
					// (lib/approvals/plan-binding.ts); the runner compares it again before applying.
					configuration_hash: configurationHashOf(configSnapshot),
					status: "QUEUED",
					// New trace root for this provisioning operation (enqueue → claim → runner).
					traceparent: newTraceparent(),
					...(runnerId ? { assigned_runner_id: runnerId } : {}),
				}),
				key,
			);
			// A concurrent approval of the same proposal committed first: its job IS this one.
			if (!job.created) return { jobId: job.id, created: false };

			await enqueueEnvTransition(tx, environment.id, "enqueuePlan", job.id, {
				orgId: actor.orgId,
				projectId,
			});
			return { jobId: job.id, created: true };
		},
	);

	// Committed: the job exists, so the row that says it was asked for is written now. A repeat of an
	// approval key queued nothing and records nothing.
	if (result.created) {
		recordAllowed(actor, "plan", { type: "project", id: projectId }, {
			recordAs: "plan.queued",
			resourceName: environment.name,
			place: { projectId, environmentId: environment.id, jobId: result.jobId },
		});
	}
	notifyScaler();
	return { jobId: result.jobId };
}

/** What {@link planPullRequestCandidate} came to: the PLAN job, or why the row is not planned. */
export type PullRequestCandidatePlan =
	| { queued: true; jobId: string }
	| { queued: false; reason: PullRequestPlanRefusal };

/**
 * Queues the PLAN of one pull request's CANDIDATE design for one environment (#6879, GIT-G5): the
 * `git_pr_plans` row `prPlanId` names the pull request head and the environment, and the design is
 * the one the DESIGN_FILE job of that head planned — read on the server, never taken from the caller.
 *
 * The snapshot is the candidate's (`buildConfigSnapshot` with a candidate, rolled back), with every gate
 * a plan of the stored design gets. The job is NOT the environment's plan: it does not move the
 * environment's status, and its end is recorded on the row (lib/git/pr-loop/plan-outcome.ts). At most
 * one job per row: the row's job key makes a repeated call answer with the job already queued.
 *
 * Authorized as `plan` on the project the row resolves to. A row the caller's org cannot see is a 404.
 */
export async function planPullRequestCandidate(prPlanId: string): Promise<PullRequestCandidatePlan> {
	const id = z.string().uuid().parse(prPlanId);
	const target = await readPullRequestPlanTarget(await currentActor(), id);
	if (!target) notFound();
	// Recorded after the job exists (A-33), like planProject.
	const actor = await authorizeDeferred("plan", { type: "project", id: target.projectId });
	if (!target.candidate.ok) return { queued: false, reason: target.candidate.reason };
	const key: ApprovalKeyScope = {
		orgId: actor.orgId,
		projectId: target.projectId,
		userId: actor.userId,
		storedKey: prPlanJobKey(id),
	};
	const existing = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		findApprovedJob(tx, key),
	);
	if (existing) return { queued: true, jobId: existing.id };
	await assertUsageAllowed(actor.orgId);
	await assertJobQuotaAllowed(actor.orgId);
	const { identity, environment, configSnapshot, iacSource } = await buildConfigSnapshot(
		actor,
		target.projectId,
		target.environmentId,
		"plan",
		{ writes: target.candidate.writes },
	);
	assertIacSourceQueueable(iacSource, "plan");
	assertGitopsDeliveryQueueable(configSnapshot);
	await assertConnectorPermissionsCurrent(identity, iacSource);

	const result = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const job = await insertJobOnce(
			tx,
			signedJob({
				user_id: actor.userId,
				org_id: actor.orgId,
				project_id: target.projectId,
				environment_id: environment.id,
				cloud_identity_id: identity.id,
				// Counted against the org's daily job quota like any plan a person starts: a stream of
				// pushes is not a way around it.
				initiated_by: "user",
				job_type: "PLAN",
				config_snapshot: configSnapshot,
				// What a deploy after the merge compares against: the stored design then IS this
				// candidate, so the two hashes are equal exactly when nothing else moved.
				configuration_hash: configurationHashOf(configSnapshot),
				status: "QUEUED",
				traceparent: newTraceparent(),
			}),
			key,
		);
		// No environment transition: this plan is of a design that is not stored.
		await tx
			.update(gitPrPlans)
			.set({ plan_job_id: job.id, status: "queued", updated_at: new Date() })
			.where(eq(gitPrPlans.id, id));
		return { queued: true as const, jobId: job.id, created: job.created };
	});
	if (result.created) {
		recordAllowed(actor, "plan", { type: "project", id: target.projectId }, {
			recordAs: "plan.queued",
			resourceName: environment.name,
			place: { projectId: target.projectId, environmentId: environment.id, jobId: result.jobId },
		});
	}
	notifyScaler();
	return { queued: true, jobId: result.jobId };
}

/** True when a frozen config snapshot carries at least one repo-sourced service — a W2
 * build input (the in-cluster kaniko build turns it into a pushed image). */
function hasRepoSourcedServices(configSnapshot: {
	services?: { source?: { kind?: string } | null }[];
}): boolean {
	return (configSnapshot.services ?? []).some(
		(s) => s?.source?.kind === "repo",
	);
}

/**
 * Queue a BUILD job (W2 image build & push): kaniko builds every repo-sourced service's
 * image IN the environment's own cluster and pushes it to the provisioned registry via
 * the build-SA's IRSA (keyless). On SUCCESS the job-status route persists each digest to
 * project_services.resolved_image and chains the app DEPLOY (builds.ts), which renders
 * the services with real images. The build runs in-cluster, so it only queues off an
 * ACTIVE (provisioned) environment.
 *
 * The chained DEPLOY is queued with nobody asking, so the deploy is authorized here, where the
 * BUILD is queued (`requireApplyAuthorization`); `approvalId` is the approval the caller presents.
 */
export async function buildProject(
	projectId: string,
	environmentId?: string | null,
	runnerId?: string | null,
	approvalId?: string | null,
) {
	// Recorded after the job exists and its apply authorization passed (A-33): `authorize()` wrote
	// "deployed" before the gates and the approval check, so a refused deploy still read as one.
	const actor = await authorizeDeferred("deploy", { type: "project", id: projectId });
	// Defense-in-depth: a client-supplied assigned runner must belong to the
	// caller's org (claim_next_job blocks the execution, this blocks the enqueue).
	if (runnerId) await assertRunnerInOrg(getServiceDb(), runnerId, actor.orgId);
	await assertUsageAllowed(actor.orgId);
	await assertJobQuotaAllowed(actor.orgId);
	const owner = actor.userId;
	const { identity, environment, configSnapshot } = await buildConfigSnapshot(
		actor,
		projectId,
		environmentId,
		"deploy",
	);

	if (!hasRepoSourcedServices(configSnapshot))
		throw new Error(
			"Nothing to build — this environment has no repo-sourced services.",
		);
	// A successful BUILD chains the DEPLOY on this same snapshot (builds.ts), so it is gated here.
	assertGitopsDeliveryQueueable(configSnapshot);
	if (environment.status !== "ACTIVE")
		throw new Error(
			"Builds run in the environment's own cluster — provision the infrastructure first.",
		);

	const result = await withScope(
		{ ownerId: owner, orgId: actor.orgId },
		async (tx) => {
			const [job] = await tx
				.insert(jobs)
				.values(
					signedJob({
						user_id: owner,
						org_id: actor.orgId,
						project_id: projectId,
						environment_id: environment.id,
						cloud_identity_id: identity.id,
						initiated_by: "user",
						job_type: "BUILD",
						config_snapshot: configSnapshot,
						status: "QUEUED",
						// New trace root for this build operation (enqueue → claim → runner).
						traceparent: newTraceparent(),
						...(runnerId ? { assigned_runner_id: runnerId } : {}),
					}),
				)
				.returning({ id: jobs.id });

			const authorized = await requireApplyAuthorization(
				tx,
				{ kind: "actor", actor },
				"deploy",
				{
					orgId: actor.orgId,
					projectId,
					environmentId: environment.id,
					jobId: job.id,
				},
				approvalId,
			);

			await enqueueEnvTransition(tx, environment.id, "enqueueDeploy", job.id, {
				orgId: actor.orgId,
				projectId,
			});

			await tx.insert(auditLog).values({
				project_id: projectId,
				user_id: owner,
				action: "PROVISIONED",
				changes: {
					job_id: job.id,
					environment_id: environment.id,
					job_type: "BUILD",
				},
			});

			return { jobId: job.id, approvalId: authorized.approvalId };
		},
	);

	// Committed: the BUILD exists and its deploy was authorized, so "asked to deploy" is true now.
	recordAllowed(actor, "deploy", { type: "project", id: projectId }, {
		recordAs: "deploy.requested",
		resourceName: environment.name,
		place: { projectId, environmentId: environment.id, jobId: result.jobId, approvalId: result.approvalId },
	});
	notifyScaler();
	return { jobId: result.jobId };
}

/**
 * What {@link provisionProject} answers for a job an approval key already queued: the same shape a
 * fresh enqueue of that job type answers, so the caller cannot tell a repeat from a first call.
 */
function keyedDeployResult(
	jobId: string,
	jobType: Job["job_type"],
): { jobId: string; jobType?: "BUILD" } {
	return jobType === "BUILD" ? { jobId, jobType: "BUILD" } : { jobId };
}

/**
 * Queues the DEPLOY of a reviewed plan: `planJobId` names a PLAN job of this environment, and the
 * DEPLOY applies exactly that plan (decision M23). The plan must be current — succeeded, planned from
 * the configuration this deploy would apply, nothing run on the environment since — and carry a plan
 * digest; otherwise a {@link PlanBindingError} says to plan again (lib/approvals/plan-binding.ts). The
 * DEPLOY carries the plan's digest, and the runner applies the saved plan only when it matches.
 *
 * `approvalKey` makes it at most once per key, as in {@link planProject} (#5797): a repeated
 * approval of one deploy proposal returns the job it already queued and applies nothing twice.
 *
 * `approvalKey` and `approvalId` are different things. The key only makes a repeated call return
 * the same job. `approvalId` names the approval the caller presents for this deploy, and is
 * handed to `requireApplyAuthorization` with the DEPLOY. A job a key already queued is returned as
 * it is and is not asked about again.
 *
 * `verifyOverride` is a verification exception for this deploy (`deployWithExceptionAction`). It is
 * written IN the insert, so the job is never QUEUED without it: a runner that claims the job the
 * moment it commits already sees the waiver. Writing it afterwards would race the runner.
 *
 * Without one, the deploy carries the environment's pending RENEWAL, if one is waiting and has not
 * passed its end (lib/evidence/pending-exception.ts): read in this transaction, written in the same
 * insert, and marked consumed by this job. With one, a waiting renewal is
 * cancelled: the person deploying named the exception they meant.
 */
export async function provisionProject(
	projectId: string,
	planJobId?: string,
	runnerId?: string | null,
	environmentId?: string | null,
	approvalKey?: string | null,
	approvalId?: string | null,
	verifyOverride?: VerifyOverrideInput | null,
) {
	// Recorded after the DEPLOY exists and its apply authorization passed (A-33). `authorize()` used to
	// write "deployed" here, before the plan-limit, gate, approval and validation refusals below — so a
	// refused deploy read as a deploy (GP-X-11). A denial is still recorded, by the PDP.
	const actor = await authorizeDeferred("deploy", { type: "project", id: projectId });
	// Defense-in-depth: a client-supplied assigned runner must belong to the
	// caller's org (claim_next_job blocks the execution, this blocks the enqueue).
	if (runnerId) await assertRunnerInOrg(getServiceDb(), runnerId, actor.orgId);
	const key = approvalKeyScope("deploy", approvalKey, {
		orgId: actor.orgId,
		projectId,
		userId: actor.userId,
	});
	if (key) {
		// Already approved: answer with that job, ahead of the spend gates (see planProject).
		const existing = await withScope(
			{ ownerId: actor.userId, orgId: actor.orgId },
			(tx) => findApprovedJob(tx, key),
		);
		if (existing) return keyedDeployResult(existing.id, existing.job_type);
	}
	await assertUsageAllowed(actor.orgId);
	await assertJobQuotaAllowed(actor.orgId);
	const owner = actor.userId;
	const { identity, environment, configSnapshot, iacSource } =
		await buildConfigSnapshot(
			actor,
			projectId,
			environmentId,
			"deploy",
		);
	assertIacSourceQueueable(iacSource, "deploy");
	assertGitopsDeliveryQueueable(configSnapshot);
	await assertConnectorPermissionsCurrent(identity, iacSource, "deploy");

	// The configuration this deploy would apply now; a named plan is current only when it was
	// planned from exactly this (lib/approvals/plan-binding.ts).
	const configurationHash = configurationHashOf(configSnapshot);

	const result = await withScope(
		{ ownerId: owner, orgId: actor.orgId },
		async (tx) => {
			// Decision M23: a deploy someone asks for applies a current reviewed plan of this
			// environment. Resolved in the transaction that inserts the DEPLOY, so the plan read and
			// the "nothing ran since" read see the same state the insert commits against.
			const plan = await resolveReviewedPlan(tx, {
				projectId,
				environmentId: environment.id,
				planJobId,
				configurationHash,
			});
			const renewal = verifyOverride ? null : await takePendingRenewal(tx, environment.id);
			const override = verifyOverride ?? renewal?.override ?? null;
			const job = await insertJobOnce(
				tx,
				signedJob({
					user_id: owner,
					org_id: actor.orgId,
					project_id: projectId,
					environment_id: environment.id,
					cloud_identity_id: identity.id,
					initiated_by: "user",
					job_type: "DEPLOY",
					config_snapshot: configSnapshot,
					// The runner applies the plan file of `plan_job_id` only when it hashes to
					// `plan_sha256`, and re-checks `configuration_hash` against the plan's.
					configuration_hash: configurationHash,
					plan_job_id: plan.planJobId,
					plan_sha256: plan.planSha256,
					status: "QUEUED",
					// New trace root for this provisioning operation (enqueue → claim → runner).
					traceparent: newTraceparent(),
					...(runnerId ? { assigned_runner_id: runnerId } : {}),
					...(override ? { verify_override: override } : {}),
				}),
				key,
			);
			// A concurrent approval of the same proposal committed first: its job IS this one.
			if (!job.created) return { answer: keyedDeployResult(job.id, job.jobType), recorded: null };
			if (renewal) {
				await settlePendingRenewal(tx, environment.id, job.id, { takenId: renewal.id });
			} else if (verifyOverride) {
				await settlePendingRenewal(tx, environment.id, job.id, { supersededBy: owner });
			}

			const authorized = await requireApplyAuthorization(
				tx,
				{ kind: "actor", actor },
				"deploy",
				{
					orgId: actor.orgId,
					projectId,
					environmentId: environment.id,
					jobId: job.id,
					planJobId: plan.planJobId,
				},
				approvalId,
			);

			await enqueueEnvTransition(tx, environment.id, "enqueueDeploy", job.id, {
				orgId: actor.orgId,
				projectId,
			});

			await tx.insert(auditLog).values({
				project_id: projectId,
				user_id: owner,
				action: "PROVISIONED",
				changes: { job_id: job.id, environment_id: environment.id },
			});

			return {
				answer: { jobId: job.id },
				recorded: { jobId: job.id, approvalId: authorized.approvalId, planSha256: plan.planSha256 },
			};
		},
	);

	// Committed: the DEPLOY exists, so "asked to deploy" is true now, with the approval it consumed and
	// the digest of the plan it applies. A job an approval key had already queued records nothing again.
	if (result.recorded) {
		recordAllowed(actor, "deploy", { type: "project", id: projectId }, {
			recordAs: "deploy.requested",
			resourceName: environment.name,
			place: {
				projectId,
				environmentId: environment.id,
				jobId: result.recorded.jobId,
				approvalId: result.recorded.approvalId,
			},
			// The digest the runner applies (a reference, never plan output); the cost is the plan's row.
			details: { kind: "plan", plan_sha256: result.recorded.planSha256, cost_delta_monthly: null },
		});
	}
	notifyScaler();
	return result.answer;
}

/**
 * Why a drift check on `environmentId` is refused, or null when it may run. A drift check compares the
 * cloud against what was deployed, so an environment with nothing deployed has nothing to check:
 * released, torn down (a successful DESTROY with no DEPLOY since, `tornDownSql`) or marked destroyed,
 * or never deployed (no deploy stamp and no partial apply, `envFootprint`). Reads through `db`, the
 * enqueue's own transaction.
 */
async function driftRefusalFor(
	db: Pick<Tx, "select">,
	environmentId: string,
): Promise<string | null> {
	const [env] = await db
		.select({
			status: projectEnvironments.status,
			lastDeployedAt: projectEnvironments.last_deployed_at,
			// Bound as a parameter: inside these subqueries a bare column would resolve to `jobs`'.
			tornDown: tornDownSql(sql`${environmentId}::uuid`),
			partial: partialDeploySql(sql`${environmentId}::uuid`),
		})
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, environmentId))
		.limit(1);
	if (env?.status === "RELEASED") {
		return "This environment was released: Alethia no longer manages it, so it does not check it for drift.";
	}
	if (env?.tornDown === true || env?.status === "DESTROYED") {
		return "This environment was destroyed: nothing of it runs in your cloud account, so there is nothing to check for drift. Deploy it to check it again.";
	}
	if (envFootprint(env?.lastDeployedAt != null, env?.partial === true) === "none") {
		return "This environment has not been deployed yet, so there is nothing to check for drift. Deploy it first.";
	}
	return null;
}

/**
 * Queue a DETECT_DRIFT job — the runner runs `tofu plan -refresh-only -json` and
 * `drift.Analyze` on the environment's provisioned state, and posts the posture back
 * (persisted to `environment_drift` by the job-status route). The day-2 "keep proving
 * it" trigger; called manually from the UI/assistant or by a scheduler.
 */
export async function queueDriftDetection(
	projectId: string,
	environmentId?: string | null,
	runnerId?: string | null,
) {
	// Gated as `deploy`, but NOT recorded as one (A-34): `authorize()` wrote "deployed project …" for
	// every drift check. The check's row is its outcome — `drift.checked` or `drift.found` — written by
	// the job-status route once the runner reports it (the seam that knows the outcome, A-33). A denial is
	// still recorded, by the PDP.
	const actor = await authorizeDeferred("deploy", { type: "project", id: projectId });
	// Defense-in-depth: a client-supplied assigned runner must belong to the
	// caller's org (claim_next_job blocks the execution, this blocks the enqueue).
	if (runnerId) await assertRunnerInOrg(getServiceDb(), runnerId, actor.orgId);
	await assertJobQuotaAllowed(actor.orgId);
	const owner = actor.userId;
	// "drift", named: the parameter defaults to "deploy", so a drift check left on the default was
	// gated as one, and #6964's cloud refusal would have refused it with the deploys. A drift check
	// changes nothing on the cloud, so none of the gates for paths that create apply to it.
	const { identity, environment, configSnapshot } = await buildConfigSnapshot(
		actor,
		projectId,
		environmentId,
		"drift",
	);
	const result = await withScope(
		{ ownerId: owner, orgId: actor.orgId },
		async (tx) => {
			// A drift check compares the cloud against what was deployed. With nothing deployed — never,
			// or torn down since — there is nothing to compare, and the refresh-only plan over an empty
			// state fails on the template's own locals (beta-r3, 2026-12-21). Refused with the reason,
			// not queued as a job that will fail.
			const nothingDeployed = await driftRefusalFor(tx, environment.id);
			if (nothingDeployed) throw new JobRefusalError(nothingDeployed);
			const [job] = await tx
				.insert(jobs)
				.values(
					signedJob({
						user_id: owner,
						org_id: actor.orgId,
						project_id: projectId,
						environment_id: environment.id,
						cloud_identity_id: identity.id,
						initiated_by: "user",
						job_type: "DETECT_DRIFT",
						config_snapshot: configSnapshot,
						status: "QUEUED",
						// New trace root for this drift-detection operation (enqueue → claim → runner).
						traceparent: newTraceparent(),
						...(runnerId ? { assigned_runner_id: runnerId } : {}),
					}),
				)
				.returning({ id: jobs.id });
			return { jobId: job.id };
		},
	);

	notifyScaler();
	return result;
}

/** Options for {@link destroyProject}. */
export interface DestroyProjectOptions {
	/**
	 * Destroy the environments placed on the target's Fabric too (#5249). Without it, destroying a
	 * `dedicated` environment that still hosts live `namespace`/`vcluster` tenants is REFUSED with a
	 * {@link FabricHasLiveTenantsError} naming them. Ignored for a target that owns no Fabric.
	 */
	cascade?: boolean;
	/**
	 * The approval the caller presents for this destroy. Handed to `requireApplyAuthorization` with
	 * every DESTROY the call queues, the cascaded ones included.
	 */
	approvalId?: string | null;
}

/** One DESTROY job a {@link destroyProject} call queued, in the order the tree destroys them. */
export interface QueuedDestroy {
	jobId: string;
	environmentId: string;
	name: string;
}

/**
 * Queue a DESTROY job to tear down a project's environment in the cloud — mirrors
 * provisionProject but with job_type DESTROY: the env moves to QUEUED and a runner
 * destroys the provisioned resources. Distinct from deleteProject, which only drops the
 * DB rows. Used by the canvas Pending Changes bar's Destroy action and by `POST /api/jobs`.
 *
 * A `dedicated` environment owns its Fabric — the cluster every `namespace`/`vcluster` environment
 * placed on that Fabric runs in. Destroying it while those tenants are live orphans them and leaks
 * their per-namespace cloud identities (#5249), so:
 *
 *   - by DEFAULT it is refused, with a {@link FabricHasLiveTenantsError} naming each live tenant;
 *   - with `cascade`, one transaction queues a DESTROY for every live tenant AND for the target, each
 *     audited. The ORDER — tenants before owner — is not left to timing: `claim_next_job` will not hand
 *     the owner's DESTROY to a runner while any live tenant remains on its Fabric
 *     (`destroy_waits_on_tenants`, lib/db/programmables.sql). A tenant whose destroy is already in
 *     flight is not queued twice; the owner simply waits for it.
 *
 * Returns the target's job as `jobId` (what every pre-cascade caller reads) and every queued job, in
 * destroy order, as `jobs`.
 */
export async function destroyProject(
	projectId: string,
	environmentId?: string | null,
	runnerId?: string | null,
	options: DestroyProjectOptions = {},
): Promise<{ jobId: string; jobs: QueuedDestroy[] }> {
	// Recorded after every DESTROY exists and its apply authorization passed (A-33), one row per
	// environment it will tear down. A denial is still recorded, by the PDP.
	const actor = await authorizeDeferred("destroy", { type: "project", id: projectId });
	// Defense-in-depth: a client-supplied assigned runner must belong to the
	// caller's org (claim_next_job blocks the execution, this blocks the enqueue).
	if (runnerId) await assertRunnerInOrg(getServiceDb(), runnerId, actor.orgId);
	await assertUsageAllowed(actor.orgId);
	await assertJobQuotaAllowed(actor.orgId);
	const owner = actor.userId;
	const scope = { ownerId: owner, orgId: actor.orgId };
	const target = await buildConfigSnapshot(
		actor,
		projectId,
		environmentId,
		"destroy",
	);
	assertIacSourceQueueable(target.iacSource, "destroy");

	// Who else lives on this environment's Fabric? Always empty for a non-dedicated target — a
	// namespace or vcluster owns no cluster, so destroying it orphans nobody and is never blocked here.
	const { tenants, tenantDestroysInFlight } = await withScope(scope, async (tx) => {
		const live = await readLiveFabricTenants(tx, target.environment);
		if (live.length === 0) return { tenants: live, tenantDestroysInFlight: new Set<string>() };
		const inFlight = await tx
			.select({ environment_id: jobs.environment_id })
			.from(jobs)
			.where(
				and(
					inArray(
						jobs.environment_id,
						live.map((t) => t.id),
					),
					eq(jobs.job_type, "DESTROY"),
					inArray(jobs.status, ["QUEUED", "CLAIMED", "PROCESSING"]),
				),
			);
		return {
			tenants: live,
			tenantDestroysInFlight: new Set(
				inFlight.flatMap((r) => (r.environment_id ? [r.environment_id] : [])),
			),
		};
	});

	if (tenants.length > 0 && !options.cascade) {
		throw new FabricHasLiveTenantsError(target.environment.name, tenants);
	}

	// Snapshot each tenant still to be queued BEFORE opening the write transaction —
	// buildConfigSnapshot runs its own scoped reads. A tenant whose DESTROY is already queued or
	// running is skipped: queueing it again would be refused by the env-status CAS anyway, and the
	// owner's DESTROY waits for it at claim time either way.
	const tenantSnapshots: Array<Awaited<ReturnType<typeof buildConfigSnapshot>>> = [];
	for (const t of tenants) {
		if (tenantDestroysInFlight.has(t.id)) continue;
		const snap = await buildConfigSnapshot(
			actor,
			projectId,
			t.id,
			"destroy",
		);
		assertIacSourceQueueable(snap.iacSource, "destroy");
		tenantSnapshots.push(snap);
	}
	const cascadeOf =
		tenants.length > 0
			? { cascade_of: target.environment.id, cascade_tenants: tenants.map((t) => t.id) }
			: {};

	// ONE transaction for the whole tree: if any env refuses its CAS (a job already in flight on it),
	// nothing is queued — never half a cascade.
	const queued = await withScope(scope, async (tx) => {
		const out: Array<QueuedDestroy & { approvalId: string | null }> = [];
		// Tenants first, owner last — the same order the claim predicate enforces, so the job ids and
		// the audit trail read in the order the teardown will actually happen.
		for (const snap of [...tenantSnapshots, target]) {
			const [job] = await tx
				.insert(jobs)
				.values(
					signedJob({
						user_id: owner,
						org_id: actor.orgId,
						project_id: projectId,
						environment_id: snap.environment.id,
						cloud_identity_id: snap.identity.id,
						initiated_by: "user",
						job_type: "DESTROY",
						config_snapshot: snap.configSnapshot,
						status: "QUEUED",
						// New trace root for this teardown operation (enqueue → claim → runner).
						traceparent: newTraceparent(),
						...(runnerId ? { assigned_runner_id: runnerId } : {}),
					}),
				)
				.returning({ id: jobs.id });

			const authorized = await requireApplyAuthorization(
				tx,
				{ kind: "actor", actor },
				"destroy",
				{
					orgId: actor.orgId,
					projectId,
					environmentId: snap.environment.id,
					jobId: job.id,
					// A tenant's DESTROY exists because the target's cascaded to it.
					...(snap === target
						? {}
						: { cascadeOfEnvironmentId: target.environment.id }),
				},
				options.approvalId,
			);

			await enqueueEnvTransition(
				tx,
				snap.environment.id,
				"enqueueDestroy",
				job.id,
				{ orgId: actor.orgId, projectId },
			);

			await tx.insert(auditLog).values({
				project_id: projectId,
				user_id: owner,
				action: "DESTROYED",
				changes: {
					job_id: job.id,
					environment_id: snap.environment.id,
					...cascadeOf,
				},
			});

			out.push({
				jobId: job.id,
				environmentId: snap.environment.id,
				name: snap.environment.name,
				approvalId: authorized.approvalId,
			});
		}
		return out;
	});

	// Committed: every DESTROY exists. "Asked to destroy" is one row per environment, tenants first,
	// in the order the teardown happens; `environment.destroyed` follows from the runner's report.
	for (const q of queued) {
		recordAllowed(actor, "destroy", { type: "project", id: projectId }, {
			recordAs: "environment.destroy_requested",
			resourceName: q.name,
			place: { projectId, environmentId: q.environmentId, jobId: q.jobId, approvalId: q.approvalId },
		});
	}
	notifyScaler();
	const own = queued[queued.length - 1];
	return {
		jobId: own.jobId,
		jobs: queued.map(({ jobId, environmentId, name }) => ({ jobId, environmentId, name })),
	};
}

// ============================================================
// Delete
// ============================================================

// What blocks deleting a project or an environment is `listDeleteBlockers` (lib/deletion/list.ts,
// #6927) — the same list the delete dialog, the CLI and MCP show before the person confirms. Each
// delete below asks it again on confirm: the dialog's list is a courtesy, this is the rule.

/**
 * Permanently deletes a project record. Child rows (environments, components, promotions, drift)
 * cascade; jobs keep their history with a null project reference. This does NOT tear down
 * provisioned cloud infrastructure — it refuses while anything blocks it (an environment that is
 * live, in flight, or FAILED with resources still in its state), so the caller must destroy or
 * release those environments first.
 *
 * That refusal is RETURNED, not thrown (#4644): it used to be a `throw new Error("This project has
 * live or in-flight environments…")`, and a production build redacted it, so the Danger Zone closed
 * its dialog and said nothing the user could act on. See {@link ProjectRefusal}.
 */
export async function deleteProject(
	projectId: string,
): Promise<DeleteProjectResult> {
	// Recorded AFTER the delete, with the name read BEFORE it (#6735): the row is gone by the time
	// anything could look the name up, and `authorize()` also recorded a deletion the live-env check
	// below then refused.
	const actor = await authorizeDeferred("destroy", { type: "project", id: projectId });
	// The one project delete (lib/deletion/project-delete.ts, #8877): the CLI and MCP run it too. It
	// refuses while anything blocks it — deleting would orphan cloud resources (#6927).
	const outcome = await withActorScope(actor, (tx) => deleteProjectIn(tx, projectId));
	if (!outcome.ok) return { ok: false, error: deleteBlockedMessage("project", outcome.blockers) };
	recordAllowed(actor, "destroy", { type: "project", id: projectId }, { resourceName: outcome.name ?? null });
	// After the commit: a released environment's read-only state goes with its project (#6927).
	await removeStateCopies(outcome.stateKeys);
	return { ok: true };
}

// ============================================================
// Duplicate for another provider
// ============================================================

// `projectServices.type` and the env's `environment_stage` source are now pgEnum-backed (see
// schema/enums.ts), so getProject returns them already narrowed — the #580 narrowing helpers are gone.

/** Converts a project's DB representation to ProjectFormData for duplication / pre-populating forms. */
export async function getProjectAsFormData(
	projectId: string,
	environmentId?: string | null,
): Promise<{ formData: ProjectFormData; provider: CloudProviderSlug }> {
	const source = await getProject(projectId, environmentId);

	let provider: CloudProviderSlug = "aws";
	if (source.project.cloud_identity_id) {
		const actor = await currentActor();
		const ci = await withActorScope(actor, async (tx) => {
			const [row] = await tx
				.select({ provider: cloudIdentities.provider })
				.from(cloudIdentities)
				.where(eq(cloudIdentities.id, source.project.cloud_identity_id!))
				.limit(1);
			return row;
		});
		if (!ci) throw new Error("Cloud identity not found");
		provider = asCloudProviderSlug(ci.provider);
	}

	const formData: ProjectFormData = {
		project: {
			project_name: source.project.project_name,
			environment_stage: source.project.environment_stage,
			region: source.project.region,
			cloud_identity_id: source.project.cloud_identity_id ?? "",
			iac_version: source.project.iac_version,
			// A duplicate of an AI Workloads project runs the same KServe, so it keeps the marker.
			webhook_ca_consumers: source.project.webhook_ca_consumers,
		},
		network: source.components.network
			? {
					provision_network: source.components.network.provision_network,
					cidr_block: source.components.network.cidr_block ?? "10.0.0.0/16",
					single_nat_gateway:
						source.components.network.single_nat_gateway ?? true,
					network_id: source.components.network.network_id ?? undefined,
					// Carry the brownfield subnet selection across a clone/duplicate — an
					// explicit copy is required, else the field is silently dropped (#1352).
					subnet_ids: source.components.network.subnet_ids ?? [],
				}
			: {
					provision_network: true,
					cidr_block: "10.0.0.0/16",
					single_nat_gateway: true,
				},
		cluster: source.components.cluster
			? {
					cluster_version:
						source.components.cluster.cluster_version ??
						DEFAULT_K8S_VERSION[provider],
					instance_types: source.components.cluster.instance_types ?? [],
					// Carried, or a canvas save — delete-then-insert — wipes the size it never loaded
					// (#5267).
					node_size: source.components.cluster.node_size ?? undefined,
					// Carried for the same reason (#5266): the migration pinned `spot` onto running aws
					// clusters, and a save that dropped it would replace their node groups.
					capacity_type: source.components.cluster.capacity_type ?? undefined,
					node_min_size: source.components.cluster.node_min_size ?? 2,
					node_max_size: source.components.cluster.node_max_size ?? 5,
					node_desired_size: source.components.cluster.node_desired_size ?? 2,
					node_disk_size_gb:
						source.components.cluster.node_disk_size_gb ?? undefined,
					cluster_admins: source.components.cluster.cluster_admins ?? [],
					provider_config: source.components.cluster.provider_config ?? {},
				}
			: {
					cluster_version: DEFAULT_K8S_VERSION[provider],
					instance_types: [],
					node_min_size: 2,
					node_max_size: 5,
					node_desired_size: 2,
					cluster_admins: [],
					provider_config: {},
				},
		// `provider` is DESIGN — which DNS backend this environment uses — and must round-trip.
		// Omitting it while KEEPING provider_config was the worst version of this bug: the reconcile
		// is delete-then-insert, so a canvas save re-inserted the Cloudflare knobs with no slug to
		// give them meaning, and DNSProvider() silently fell back to the cloud's native backend. Same
		// class as the secrets wipe; the registries below have always carried it.
		dns: source.components.dns
			? {
					enabled: source.components.dns.enabled,
					provider: source.components.dns.provider ?? undefined,
					zone_id: source.components.dns.zone_id ?? undefined,
					domain_name: source.components.dns.domain_name ?? undefined,
					managed_certificate:
						source.components.dns.managed_certificate ?? false,
					waf_enabled: source.components.dns.waf_enabled ?? false,
					provider_config: source.components.dns.provider_config ?? {},
				}
			: { enabled: false },
		repositories: source.components.repositories
			? {
					apps_destination_repo:
						source.components.repositories.apps_destination_repo ?? undefined,
					// An explicit copy is required, else the overlay path is silently
					// dropped and the clone quietly syncs the repo root instead.
					apps_path: source.components.repositories.apps_path ?? undefined,
				}
			: {},
		source_repos: source.components.source_repos.map((r) => ({
			repo_url: r.repo_url,
			ref: r.ref ?? undefined,
			scan_path: r.scan_path,
			services: r.services ?? [],
		})),
		databases: source.components.databases.map((db) => ({
			name: db.name,
			engine: db.engine ?? undefined,
			engine_version: db.engine_version ?? undefined,
			instance_class: db.instance_class ?? undefined,
			min_capacity: db.min_capacity ?? undefined,
			max_capacity: db.max_capacity ?? undefined,
			port: db.port ?? undefined,
			backup_retention_days: db.backup_retention_days ?? undefined,
			iam_auth: db.iam_auth ?? undefined,
		})),
		caches: source.components.caches.map((c) => ({
			name: c.name,
			engine: c.engine ?? undefined,
			engine_version: c.engine_version ?? undefined,
			node_type: c.node_type ?? undefined,
			num_cache_nodes: c.num_cache_nodes ?? undefined,
			multi_az: c.multi_az ?? undefined,
			provider_config: c.provider_config ?? undefined,
		})),
		queues: source.components.queues.map((q) => ({
			name: q.name,
			ordered: q.ordered ?? undefined,
			visibility_timeout: q.visibility_timeout ?? undefined,
			message_retention: q.message_retention ?? undefined,
		})),
		topics: source.components.topics.map((t) => ({
			name: t.name,
			subscriptions: t.subscriptions ?? [],
			provider_config: t.provider_config ?? undefined,
		})),
		nosql_tables: source.components.nosql_tables.map((t) => ({
			name: t.name,
			partition_key: t.partition_key,
			partition_key_type: t.partition_key_type ?? undefined,
			sort_key: t.sort_key ?? undefined,
			sort_key_type: t.sort_key_type ?? undefined,
			table_type: t.table_type ?? undefined,
			capacity_mode: t.capacity_mode ?? undefined,
			point_in_time_recovery: t.point_in_time_recovery ?? undefined,
			provider_config: t.provider_config ?? undefined,
		})),
		// provider/provider_config are DESIGN (which secret store this environment reads through),
		// not provisioned state — they must round-trip. Omitting them was a silent data-loss bug:
		// updateProjectDesign reconciles delete-then-insert, so a canvas deploy re-inserted every
		// secret without its provider and the environment fell back to the cluster's native store
		// with no error. Same shape as the chart-repo wipe fixed in #1301; the registries below
		// have always carried them.
		secrets: source.components.secrets.map((s) => ({
			name: s.name,
			generate: s.generate ?? undefined,
			length: s.length ?? undefined,
			special_chars: s.special_chars ?? undefined,
			provider: s.provider ?? undefined,
			provider_config: s.provider_config ?? undefined,
		})),
		storage_buckets: source.components.storage_buckets.map((b) => ({
			name: b.name,
			versioning: b.versioning ?? undefined,
			encryption_enabled: b.encryption_enabled ?? undefined,
			public_access: b.public_access ?? undefined,
			cors_origins: b.cors_origins ?? undefined,
			provider_config: b.provider_config ?? undefined,
		})),
		// Output columns (repository_url) are provisioned state, not design — stripped here.
		container_registries: source.components.container_registries.map((r) => ({
			name: r.name,
			provider: r.provider ?? undefined,
			// Design, not provisioned state — a copied environment that silently reverted to the
			// defaults would build MUTABLE, unscanned repositories where the source has neither.
			immutable_tags: r.immutable_tags ?? undefined,
			vulnerability_scanning: r.vulnerability_scanning ?? undefined,
			provider_config: r.provider_config ?? undefined,
		})),
		helm_registries: source.components.helm_registries.map((r) => ({
			name: r.name,
			provider: r.provider ?? undefined,
			provider_config: r.provider_config ?? undefined,
		})),
		// Output columns (resolved_image) are provisioned state, not design — stripped here.
		// Bindings (W3) ARE design — the user's declared service→infra edges — so they round-trip.
		services: source.components.services.map((s) => ({
			name: s.name,
			type: s.type,
			source: s.source,
			build: s.build ?? undefined,
			env: s.env,
			bindings: s.bindings,
			ports: s.ports,
			replicas: s.replicas,
			resources: s.resources ?? undefined,
			probe: s.probe ?? undefined,
			...serviceContractFields(s),
			// Design (#10685): whether the service is public and the label it answers on. A duplicate
			// carries both, so a copied environment publishes what its source publishes.
			...designServiceExposure({ public: s.public, hostname: s.hostname ?? null }),
		})),
	};

	return { formData, provider };
}

/** {@link duplicateProjectForProvider}'s success shape, shared with its `try` wrapper. */
export interface DuplicatedProject {
	newProjectId: string;
	/** Slug of the new project, for navigating into its canvas (`/{org}/{slug}`). */
	newProjectSlug: string;
	warnings: ConversionWarning[];
}

/**
 * Where the duplicate dialog shows a refusal: `project_name` beside the name field (the name is
 * taken, or no rule accepts it), `form` above the buttons (anything about the source project or the
 * target account, which typing another name cannot fix).
 */
type DuplicateRefusalPlace = "project_name" | "form";

/** {@link tryDuplicateProjectForProvider}'s result: the clone, or a refusal and where to show it. */
export type DuplicateProjectResult =
	| ({ ok: true } & DuplicatedProject)
	| (ProjectRefusal & { field: DuplicateRefusalPlace });

/**
 * Duplicates a project config for a different cloud provider, mapping provider-specific values.
 *
 * THROWS on a refusal, like `createProject` does — see its JSDoc for why, and use
 * {@link tryDuplicateProjectForProvider} from a client component that must SHOW the refusal.
 *
 * @param sourceProjectId the project being copied
 * @param targetCloudIdentityId the verified cloud account the clone is created against
 * @param targetRegion the clone's region on the target cloud
 * @param projectName the clone's display name; when absent the derived default is used, so the
 *   action keeps a correct answer for a caller that does not have a name field (#4162)
 */
export async function duplicateProjectForProvider(
	sourceProjectId: string,
	targetCloudIdentityId: string,
	targetRegion: string,
	projectName?: string,
): Promise<DuplicatedProject> {
	// Not recorded here: `createProject` below records the create, under the clone's id and name. This
	// recorded a second, nameless "created a project" for every duplicate (#6735).
	const actor = await authorizeDeferred("create", { type: "project" });
	const owner = actor.userId;

	const { formData, provider: sourceProvider } =
		await getProjectAsFormData(sourceProjectId);

	const { targetIdentity, takenNames } = await withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({ provider: cloudIdentities.provider })
			.from(cloudIdentities)
			.where(eq(cloudIdentities.id, targetCloudIdentityId))
			.limit(1);
		const names = await tx
			.select({ project_name: projects.project_name })
			.from(projects)
			.where(eq(projects.org_id, actor.orgId));
		return { targetIdentity: row, takenNames: names.map((n) => n.project_name) };
	});

	if (!targetIdentity) throw new Error("Target cloud identity not found");

	const targetProvider = asCloudProviderSlug(targetIdentity.provider);

	const { data: converted, warnings } = convertProjectConfig(
		formData,
		sourceProvider,
		targetProvider,
	);

	converted.project.region = targetRegion;
	converted.project.cloud_identity_id = targetCloudIdentityId;
	// THE CLONE NEEDS ITS OWN NAME. `convertProjectConfig` translates services and never touches
	// `project_name`, and the same-provider branch is a bare `structuredClone` — so without this the
	// name handed to `createProject` is the SOURCE project's, in the source project's own org, and
	// #3145's uniqueness check matches the source row itself — "A project named … already exists"
	// every single time, and no project ever created. The dialog now HAS a name field (#4162), but
	// the derivation stays: it is the field's pre-filled default, and it is what a caller without a
	// field — the action is a POST-addressable id of its own — still gets.
	//
	// The user's name WINS when the dialog sent one — that is #4162's whole point, and it is also
	// the only way past the cap for a source project whose own name is within the suffix of it.
	// Nothing is asked about it here: `createProject` parses every name it is handed, after its
	// `authorize`, and a bad one comes back as the catchable `ProjectNameInvalidError` the wrapper
	// below renders. Re-asking here would put a validator in front of an action id that an
	// unauthenticated POST can reach — the ordering #4644 records.
	converted.project.project_name =
		projectName ??
		deriveDuplicateName(
			formData.project.project_name,
			targetProvider,
			takenNames,
		);

	const { project } = await createProject(converted);
	if (!project.slug) throw new Error("Duplicated project is missing a slug");

	return {
		newProjectId: project.id,
		newProjectSlug: project.slug,
		warnings,
	};
}

/**
 * Duplicates a project, RETURNING a refusal the caller can render.
 *
 * Exactly {@link tryCreateProject}'s shape, for exactly its reason, on the second screen that needs
 * it. The duplicate dialog is a `"use client"` component, so its call is a Server Action round trip
 * and a thrown message is redacted to a `digest` in a production build. That is the whole reason
 * #4162's name field would otherwise be useless: the user could edit the name, but the sentence
 * saying WHY the old one was refused — too long, or already held by the org — never reached them.
 *
 * ONLY the refusals below are mapped, each with the place it is shown (`field`): the two name
 * refusals beside the name field, the rest above the buttons. Anything else is rethrown, because an unexpected error is
 * a defect rather than advice and the dialog's `catch` is what handles it. `ProjectNameInvalidError`
 * is module-private (a `"use server"` file may export nothing but async functions), and this wrapper
 * lives in the same module for that reason.
 *
 * **IT ASKS NOTHING ABOUT THE INPUT BEFORE DELEGATING.** It is its own action id, so any check here
 * is a check made before `authorize` — an input oracle an unauthenticated POST can query. The rule
 * lives once, in `createProject`, behind its guard.
 *
 * @param sourceProjectId the project being copied
 * @param targetCloudIdentityId the verified cloud account the clone is created against
 * @param targetRegion the clone's region on the target cloud
 * @param projectName the clone's display name; absent falls back to the derived default
 * @returns the clone, or `{ ok: false, error, field }` with a sentence and where to show it
 */
export async function tryDuplicateProjectForProvider(
	sourceProjectId: string,
	targetCloudIdentityId: string,
	targetRegion: string,
	projectName?: string,
): Promise<DuplicateProjectResult> {
	try {
		const duplicated = await duplicateProjectForProvider(
			sourceProjectId,
			targetCloudIdentityId,
			targetRegion,
			projectName,
		);
		return { ok: true, ...duplicated };
	} catch (err) {
		if (err instanceof ProjectNameInvalidError) {
			return { ok: false, error: err.message, field: "project_name" };
		}
		if (err instanceof ProjectNameTakenError) {
			return { ok: false, error: err.message, field: "project_name" };
		}
		// The target account is on a cloud this deployment does not offer (#6811, #6964), or is one
		// the caller may not use. Neither is about the name, so neither is shown beside it.
		if (
			err instanceof CloudNotOfferedError ||
			err instanceof CloudIdentityRefusedError ||
			err instanceof DataServiceLimitRefusedError ||
			err instanceof ServiceHostnameClaimedError
		) {
			return { ok: false, error: err.message, field: "form" };
		}
		// The source project still holds a credential in a component's provider_config from before
		// #5565. Its own saves keep it (it is grandfathered there), but a duplicate is a NEW project,
		// where it would be a fresh plaintext copy, so createProject refuses it. Say which component
		// and how to clear it — never the value.
		if (err instanceof CredentialKnobRefusedError) {
			return {
				ok: false,
				error: `This project stores a credential in a component's settings (${err.where}), and a copy would store it again in plaintext. Open that component's Advanced section in the source project, choose "Remove the stored value" once the value is in its secret store, save, and duplicate again.`,
				field: "form",
			};
		}
		// `ProjectNameTakenError` above ALREADY covers the index race that `pickFreeProjectName`'s
		// JSDoc describes — `takenNames` is read in one transaction and the insert happens in
		// another, so two concurrent duplicates can derive the same name and
		// `projects_org_id_project_name_key` refuses the loser. `insertProjectWithDefaultFabric`
		// maps every 23505 on that index onto the class, on both the first insert and the slug
		// retry, so it arrives here typed.
		//
		// There is deliberately NO `isProjectNameTaken(err)` fallback, which is where this wrapper
		// differs from `tryCreateProject`. That fallback rebuilds the sentence from the name the
		// CALLER passed, and this caller may pass none: the name would then be the derived default,
		// which is computed inside `duplicateProjectForProvider` and is not a value this scope
		// holds. Naming the wrong project in "A project named … already exists" is worse than the
		// digest it would replace, so an unmapped error stays an unexpected one.
		throw err;
	}
}

// ============================================================
// Environments (M1) — a project owns N independently-provisionable environments.
// ============================================================

/**
 * Lists a project's environments (default first, then by creation). The Environments page re-reads
 * this on every live hint, so an allowed read is not recorded or emitted (`authorizeRead`); a refusal
 * is, once.
 */
export async function getProjectEnvironments(projectId: string) {
	const actor = await authorizeRead("view", { type: "project", id: projectId });
	const owner = actor.userId;
	return withActorScope(actor, async (tx) => {
		const environments = await tx
			.select()
			.from(projectEnvironments)
			.where(eq(projectEnvironments.project_id, projectId))
			.orderBy(
				desc(projectEnvironments.is_default),
				projectEnvironments.created_at,
			);
		return { environments };
	});
}

/**
 * Adds an environment to a project. The `name` is slugified (it feeds the tofu state
 * path + the URL); it inherits the project's region unless one is given. Never default.
 *
 * `placement` says where it runs ({@link placeAddedEnvironment}): in its own namespace on the
 * project's cluster, or on a cluster of its own; absent, the one that works for this project. It
 * used to take no placement, so every environment the console added was `dedicated` — a whole new
 * cluster.
 *
 * A name the user can fix is RETURNED as a refusal ({@link AddEnvironmentResult}), not thrown —
 * a thrown message does not survive a production build's server-action boundary.
 */
export async function addEnvironment(
	projectId: string,
	input: {
		name: string;
		stage: EnvironmentStage;
		region?: string | null;
		placement?: AddedEnvironmentPlacement;
	},
): Promise<AddEnvironmentResult> {
	// Bound to the addressed organization BEFORE the PDP (lib/promotions/org-binding.ts): RLS alone
	// would let a team-org address reach the caller's personal-workspace project.
	await assertProjectInActorOrg(await currentActor(), projectId);
	// Recorded after the environment exists, as `environment.created` (A-33, A-34): `authorize()` wrote
	// "updated project …" before the name and placement refusals below.
	const actor = await authorizeDeferred("edit", { type: "project", id: projectId });
	const owner = actor.userId;
	// One definition of what an environment name may be, shared with the CLI's `project env add`
	// and with `project create --env` (lib/validations/names.ts). The two used to disagree: this
	// path slugified `Prod` to `prod`, the create path 400'd on it.
	const problem = environmentNameProblem(input.name);
	if (problem) return { ok: false, error: problem };
	const name = normalizeEnvironmentName(input.name);
	const placement = addedEnvironmentPlacementSchema.optional().parse(input.placement);
	const result = await insertEnvironmentOrRefuse(name, () => withActorScope(actor, async (tx): Promise<AddEnvironmentResult> => {
		const [project] = await tx
			.select({ org_id: projects.org_id })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		if (!project) notFound(); // stale/deleted id → 404, not a captured error
		if (await environmentNameExists(tx, projectId, name)) {
			return environmentNameTakenRefusal(name);
		}
		const placed = await placeAddedEnvironment(tx, projectId, name, placement);
		if (!placed.ok) return placed;
		const [env] = await tx
			.insert(projectEnvironments)
			.values({
				project_id: projectId,
				user_id: owner,
				org_id: project.org_id,
				name,
				stage: input.stage,
				status: "DRAFT",
				// TRUE WHEN THE PROJECT HAS NONE, not a flat `false`. The constraint trigger makes
				// "some environments, none of them default" illegal at COMMIT, and a project CAN
				// legitimately reach zero environments — the SCOPE note in programmables.sql keeps
				// that a reported state (`CliEnvTarget.no-environments`) rather than an error. A
				// hard-coded `false` therefore made such a project UNREPAIRABLE: the one insert that
				// would fix it is refused, from the console and the CLI alike, with a raw
				// `has 1 environment(s) but 0 default` 500.
				//
				// Same expression as the integration fixtures' `defaultIfFirst`, and correct for the
				// same reason: this is a ONE-ROW insert, so the subquery is evaluated once against
				// the pre-statement snapshot. A multi-row VALUES would see that snapshot for every
				// row and set them all true.
				is_default: sql<boolean>`NOT EXISTS (
					SELECT 1 FROM public.project_environments e
					 WHERE e.project_id = ${projectId}::uuid AND e.is_default
				)`,
				region: input.region ?? null,
				fabric_id: placed.fabric_id,
				placement_mode: placed.placement_mode,
			})
			.returning();
		return { ok: true, environment: env };
	}));
	recordEnvironmentCreated(actor, projectId, result);
	return result;
}

/**
 * Creates a new environment by duplicating an existing one: it inherits the base environment's
 * stage + region AND a fresh copy of all the base env's components (services/variables/config).
 * The copy is config-only — `getProjectAsFormData` strips provisioned outputs, and the new rows
 * start `status:"PENDING"` — so the duplicate is undeployed until its own Deploy.
 *
 * Its placement is chosen, not copied ({@link placeAddedEnvironment}; absent, the one that works
 * here): a copy of production is usually the cheap tier beside it, not a second production cluster.
 */
export async function duplicateEnvironment(
	projectId: string,
	baseEnvironmentId: string,
	name: string,
	placementInput?: AddedEnvironmentPlacement,
): Promise<AddEnvironmentResult> {
	// Bound to the addressed organization BEFORE the PDP (lib/promotions/org-binding.ts): RLS alone
	// would let a team-org address reach the caller's personal-workspace project.
	await assertProjectInActorOrg(await currentActor(), projectId);
	// Recorded after the environment exists, as `environment.created` (see addEnvironment).
	const actor = await authorizeDeferred("edit", { type: "project", id: projectId });
	const owner = actor.userId;
	const problem = environmentNameProblem(name);
	if (problem) return { ok: false, error: problem };
	const slug = normalizeEnvironmentName(name);
	const placement = addedEnvironmentPlacementSchema.optional().parse(placementInput);
	// The base env's design (form shape = config only; provisioned outputs already stripped). Null
	// when the base env has no design yet (an empty env) → the duplicate is created empty too.
	const baseConfig = await getProjectAsFormData(projectId, baseEnvironmentId)
		.then((r) => r.formData)
		.catch(() => null);
	const result = await insertEnvironmentOrRefuse(slug, () => withActorScope(actor, async (tx): Promise<AddEnvironmentResult> => {
		const [base] = await tx
			.select({
				org_id: projectEnvironments.org_id,
				stage: projectEnvironments.stage,
				region: projectEnvironments.region,
			})
			.from(projectEnvironments)
			.where(
				and(
					eq(projectEnvironments.id, baseEnvironmentId),
					eq(projectEnvironments.project_id, projectId),
				),
			)
			.limit(1);
		if (!base) throw new Error("Base environment not found for this project");
		if (await environmentNameExists(tx, projectId, slug)) {
			return environmentNameTakenRefusal(slug);
		}
		// The copy writes the new environment's components: a design edit, refused in a git-managed
		// project (decision M18) — answered like this action's other refusals, before anything is written.
		try {
			await assertComponentWritable(tx, projectId, "edit");
		} catch (err) {
			if (err instanceof GitManagedWriteRefusedError) return { ok: false, error: err.message };
			throw err;
		}
		const placed = await placeAddedEnvironment(tx, projectId, slug, placement);
		if (!placed.ok) return placed;
		const [env] = await tx
			.insert(projectEnvironments)
			.values({
				project_id: projectId,
				user_id: owner,
				org_id: base.org_id,
				name: slug,
				stage: base.stage,
				status: "DRAFT",
				// TRUE WHEN THE PROJECT HAS NONE, not a flat `false`. The constraint trigger makes
				// "some environments, none of them default" illegal at COMMIT, and a project CAN
				// legitimately reach zero environments — the SCOPE note in programmables.sql keeps
				// that a reported state (`CliEnvTarget.no-environments`) rather than an error. A
				// hard-coded `false` therefore made such a project UNREPAIRABLE: the one insert that
				// would fix it is refused, from the console and the CLI alike, with a raw
				// `has 1 environment(s) but 0 default` 500.
				//
				// Same expression as the integration fixtures' `defaultIfFirst`, and correct for the
				// same reason: this is a ONE-ROW insert, so the subquery is evaluated once against
				// the pre-statement snapshot. A multi-row VALUES would see that snapshot for every
				// row and set them all true.
				is_default: sql<boolean>`NOT EXISTS (
					SELECT 1 FROM public.project_environments e
					 WHERE e.project_id = ${projectId}::uuid AND e.is_default
				)`,
				region: base.region,
				fabric_id: placed.fabric_id,
				placement_mode: placed.placement_mode,
			})
			.returning();
		if (!env) throw new Error("Failed to create environment");
		// Copy the base env's components into the new env (fresh rows, status defaults to PENDING).
		if (baseConfig) {
			// A credential stored before #5565 stays on the base env, but is NOT copied into the new
			// one: the copy's component starts without it, as a new component would (#5565). The
			// guard then has nothing left to grandfather, and refuses anything that slipped through.
			stripDesignCredentials(baseConfig);
			await assertDesignStoresNoNewCredentials(tx, projectId, baseConfig);
			await writeComponents(tx, projectId, env.id, baseConfig);
		}
		return { ok: true, environment: env };
	}));
	recordEnvironmentCreated(actor, projectId, result);
	return result;
}

/** Toggles opt-in auto-heal for an environment (reconcile re-applies the deployed design on drift). */
export async function setAutoHeal(
	projectId: string,
	environmentId: string,
	enabled: boolean,
) {
	// Bound to the addressed organization BEFORE the PDP (lib/promotions/org-binding.ts): RLS alone
	// would let a team-org address reach the caller's personal-workspace project.
	await assertProjectInActorOrg(await currentActor(), projectId);
	const actor = await authorize("edit", { type: "project", id: projectId });
	return withActorScope(actor, (tx) =>
		tx
			.update(projectEnvironments)
			.set({ auto_heal: enabled, updated_at: new Date() })
			.where(
				and(
					eq(projectEnvironments.id, environmentId),
					eq(projectEnvironments.project_id, projectId),
				),
			),
	);
}

/**
 * Turns the environment's BYO admission setting on or off (#6541). Turning it ON is refused unless the
 * latest deploy produced a complete BYO admission report (byoAdmissionChangeRefusal). With it on, the next NEW deploy puts
 * every bring-your-own namespace of the environment in admission `enforce`; turned off, the namespaces
 * it moved return to `warn`. PDP-gated on project `edit`, like setAutoHeal. The setting changes a
 * security control in both directions, so each change that changes something writes an audit row
 * naming who, which environment, and old → new, in the same transaction as the write.
 */
export async function setByoAdmissionEnforce(
	projectId: string,
	environmentId: string,
	enforce: boolean,
) {
	const input = byoAdmissionEnforceInput.parse({ projectId, environmentId, enforce });
	await assertProjectInActorOrg(await currentActor(), input.projectId);
	const actor = await authorize("edit", { type: "project", id: input.projectId });
	// The latest deploy's report: turning refusal on is refused over an incomplete one, for every
	// caller, not only the drawer. Read only when turning it on; the off switch never waits on it.
	const report = input.enforce
		? (await readGitopsDeployStatus(input.projectId, input.environmentId)).byoAdmission
		: [];
	return withActorScope(actor, (tx) => writeByoAdmissionEnforce(tx, actor.userId, input, report));
}

/** Per-component presence across a project's environments (the "where do my envs diverge" matrix). */
export interface EnvConsistency {
	envs: { id: string; name: string; stage: string }[];
	rows: {
		component_type: string;
		key: string;
		/** Per env id: `present` (aligned), `differs` (structural mismatch vs peers), or `absent`. */
		perEnv: Record<string, "present" | "differs" | "absent">;
	}[];
}

/**
 * Builds the cross-environment consistency matrix: each promotable component (keyed by type + name)
 * marked per environment as present / differs / absent. `differs` = the component exists in more than
 * one env with a diverging *structural* signature (from `designInventory`).
 *
 * The environment list is the environments domain's canonical read (`projectEnvironmentsFor`,
 * lib/rpc/procedures/environments.ts), memoised per request: inside the Environments page's render
 * it is the select the overview already made, not a second one (#7895). It is asked for with the
 * actor the `view` check answered with, so RLS scopes it exactly as before. The module is imported
 * lazily, at call time: it imports this one, and every importer of this module need not load it.
 */
export async function getEnvConsistency(
	projectId: string,
): Promise<EnvConsistency> {
	// A live-refetched read: quiet on allow, recorded once on refusal (see getProjectEnvironments).
	const actor = await authorizeRead("view", { type: "project", id: projectId });
	const { projectEnvironmentsFor } = await import("@/lib/rpc/procedures/environments");
	// The default first, then oldest first — the order the matrix's columns read in. A copy: the
	// memoised rows are shared with every other reader in the request.
	const environments = [...(await projectEnvironmentsFor(actor, projectId))].sort(
		(a, b) => Number(b.is_default) - Number(a.is_default),
	);
	const designs = await Promise.all(
		environments.map(async (e) => {
			// Reading an env's design can throw (e.g. a since-deleted cloud identity). Degrade that
			// env to an empty inventory (its components read as "absent") instead of failing the
			// whole consistency matrix — the environments list must always render.
			try {
				return {
					env: e,
					inventory: designInventory(
						(await getProjectAsFormData(projectId, e.id)).formData,
					),
				};
			} catch {
				return { env: e, inventory: [] };
			}
		}),
	);

	// composite key ("typename") → { present sigs per env }
	const keys = new Map<string, { component_type: string; key: string }>();
	const sigByEnv = new Map<string, Map<string, string>>(); // envId → (compositeKey → sig)
	for (const { env, inventory } of designs) {
		const m = new Map<string, string>();
		for (const entry of inventory) {
			const composite = `${entry.component_type}${entry.key}`;
			keys.set(composite, {
				component_type: entry.component_type,
				key: entry.key,
			});
			m.set(composite, entry.sig);
		}
		sigByEnv.set(env.id, m);
	}

	const rows = Array.from(keys.entries())
		.map(([composite, meta]) => {
			const presentSigs = new Set<string>();
			for (const m of sigByEnv.values()) {
				const s = m.get(composite);
				if (s !== undefined) presentSigs.add(s);
			}
			const diverges = presentSigs.size > 1;
			const perEnv: Record<string, "present" | "differs" | "absent"> = {};
			for (const env of environments) {
				const has = sigByEnv.get(env.id)?.has(composite);
				perEnv[env.id] = has ? (diverges ? "differs" : "present") : "absent";
			}
			return { component_type: meta.component_type, key: meta.key, perEnv };
		})
		.sort((a, b) =>
			`${a.component_type}${a.key}`.localeCompare(
				`${b.component_type}${b.key}`,
			),
		);

	return {
		envs: environments.map((e) => ({ id: e.id, name: e.name, stage: e.stage })),
		rows,
	};
}

/** `deleteEnvironment`'s argument: the project, and the environment of it to delete. */
const deleteEnvironmentInput = z.object({
	projectId: z.string().min(1),
	environmentId: z.string().min(1),
});

/**
 * Deletes a non-default environment (the default is the project's anchor) and answers with its
 * name. Like `deleteProject`, this removes the row and runs no destroy job, so it refuses while the
 * environment blocks its own delete (#6752, #6927): live, in flight, or FAILED with resources still
 * in its state. It is destroyed or released first, then deleted. Its own state object (a released
 * environment's read-only copy, or a destroyed one's empty state) is removed after the commit.
 *
 * On the mutation contract (#6800): every refusal is RETURNED. A project outside the addressed
 * organization and an environment that is not this project's are `not-found`; a refused `edit` is
 * `forbidden`; the default environment and a blocked one are `conflict`, each with the sentence the
 * page shows as it is.
 */
export async function deleteEnvironment(
	raw: z.input<typeof deleteEnvironmentInput>,
): Promise<ActionResult<{ name: string }>> {
	return defineAction({
		input: deleteEnvironmentInput,
		run: async ({ input: { projectId, environmentId } }) => {
			// Bound to the addressed organization BEFORE the PDP (lib/promotions/org-binding.ts): RLS
			// alone would let a team-org address reach the caller's personal-workspace project.
			await assertProjectInActorOrg(await currentActor(), projectId);
			const actor = await authorize("edit", { type: "project", id: projectId });
			const deleted = await withActorScope(actor, async (tx) => {
				const [env] = await tx
					.select()
					.from(projectEnvironments)
					.where(
						and(
							eq(projectEnvironments.id, environmentId),
							eq(projectEnvironments.project_id, projectId),
						),
					)
					.limit(1);
				if (!env) throw new ActionRefusal("not-found", sentence("environmentNotFoundInProjectPeriod"));
				if (env.is_default)
					throw new ActionRefusal("conflict", sentence("defaultEnvironmentNotDeletable"));
				const blockers = await listDeleteBlockers(tx, { kind: "environment", projectId, environmentId });
				if (blockers.length > 0)
					throw new ActionRefusal("conflict", deleteBlockedMessage("environment", blockers), undefined, DELETE_BLOCKED_CODE);
				await tx
					.delete(projectEnvironments)
					.where(eq(projectEnvironments.id, environmentId));
				return { name: env.name, stateKey: environmentStateKey(env) };
			});
			// After the commit: a released environment's read-only state goes with it (#6927); a
			// tenant's state is its Fabric's and has no key here.
			if (deleted.stateKey) await removeStateCopies([deleted.stateKey]);
			return { name: deleted.name };
		},
	})(raw);
}

// ============================================================
// Project settings — General tab.
// ============================================================

/**
 * Renames a project. The slug is intentionally left stable so existing URLs / bookmarks keep
 * resolving — only the display name changes.
 *
 * This was the SECOND path that minted duplicate names (#3145): it wrote the new name with no
 * uniqueness check at all, so one project could be renamed onto another's name deliberately — the
 * stable slug is what made that survivable, and what made it invisible. It is now refused, with the
 * same error and the same wording the create path uses, because "that name is taken" should not
 * depend on which screen you are standing on.
 *
 * All three refusals are RETURNED, not thrown (#4644). They were thrown, and a production build
 * redacted every one of them, so the rename field reported a digest for a thing the user could fix
 * in one keystroke. See {@link ProjectRefusal}.
 *
 * The rules are `projectNameProblem`'s — the same ones the create path applies — so a name accepted
 * on one screen is accepted on the other. That is the third round of exactly this asymmetry: the
 * comment beside the schema's `.max()` records create/rename disagreeing at 50 vs 100, and #4644
 * records the create action applying no rule at all while this one applied two of the three.
 */
export async function updateProjectName(
	projectId: string,
	name: string,
): Promise<UpdateProjectNameResult> {
	const actor = await authorize("edit", { type: "project", id: projectId });
	const project_name = normalizeProjectName(name);
	const problem = projectNameProblem(project_name);
	if (problem) return { ok: false, error: problem };
	return withActorScope(actor, async (tx) => {
		// Scoped on the project's OWN org rather than trusting the RLS session alone — the same
		// reasoning insertProjectWithDefaultFabric records, and it keeps the predicate identical
		// to the index whether or not a future caller arrives service-role.
		const [current] = await tx
			.select({ org_id: projects.org_id, resource_name: projects.resource_name })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		if (!current) notFound();

		// Case-insensitive and excluding the project itself, matching
		// `projects_org_id_project_name_key` (UNIQUE on (org_id, lower(project_name))). Excluding
		// self matters: re-saving a name unchanged, or changing only its case, must not be refused
		// as a collision with itself.
		//
		// The null-org branch mirrors the INDEX rather than being tidier than it. `org_id` is
		// nullable in the column list, and a btree unique treats NULLs as DISTINCT — so a row with
		// no org is not constrained by that index at all, and pre-checking it with
		// `IS NOT DISTINCT FROM` would refuse a rename Postgres would happily accept. In practice
		// the state is unreachable (the projects_set_org_id trigger coalesces to user_id, which is
		// NOT NULL, and programmables.sql sweeps any historical NULL), which is exactly why the
		// friendly check is skipped rather than guessed: the constraint below remains the
		// authority either way.
		if (current.org_id !== null) {
			const clash = await tx
				.select({ id: projects.id })
				.from(projects)
				.where(
					and(
						eq(projects.org_id, current.org_id),
						sql`lower(${projects.project_name}) = lower(${project_name})`,
						ne(projects.id, projectId),
					),
				)
				.limit(1);
			if (clash.length > 0)
				return {
					ok: false,
					error: new ProjectNameTakenError(project_name).message,
				};
			// A project created before resource names existed names its objects from its display name, so a
			// new display name moves them onto the names it derives. None of those may be a newer project's
			// address, or the two projects' objects would share names.
			if (current.resource_name === null) {
				const derived = legacyDerivedNames(project_name);
				const [addressTaken] = await tx
					.select({ resource_name: projects.resource_name })
					.from(projects)
					.where(
						and(
							eq(projects.org_id, current.org_id),
							inArray(projects.resource_name, derived),
							ne(projects.id, projectId),
						),
					)
					.limit(1);
				if (addressTaken)
					return {
						ok: false,
						error: `Another project already uses the address ${addressTaken.resource_name ?? ""}. Choose another name.`,
					};
			}
		}

		try {
			const [row] = await tx
				.update(projects)
				.set({ project_name, updated_at: new Date() })
				.where(eq(projects.id, projectId))
				.returning({ project_name: projects.project_name });
			if (!row) notFound(); // stale/deleted id → 404, not a captured error
			return { ok: true, project_name: row.project_name };
		} catch (err) {
			// The read above is optimistic at READ COMMITTED; the index is what enforces it. Map
			// the loser of a concurrent rename onto the same refusal rather than a raw 23505 — the
			// race and the ordinary case must read identically, which is what #3145 established and
			// what a thrown-then-redacted message took away again.
			if (isProjectNameTaken(err))
				return {
					ok: false,
					error: new ProjectNameTakenError(project_name).message,
				};
			throw err;
		}
	});
}

// ============================================================
// Flat project list.
// ============================================================

// The environment identity (name) + provisioning status live on project_environments. These
// derived fields surface the project's DEFAULT environment so single-value UI (project cards,
// switchers, detail header) reads `project.environment_stage` / `project.status` directly.
export type ProjectWithProvider = Project & {
	cloud_provider: string | null;
	environment_stage: string;
	status: string;
	default_environment_id: string | null;
};

/** The project + its default environment + cloud provider, the shape every project surface reads. */
function projectSelect() {
	return {
		project: projectColumns,
		cloud_provider: cloudIdentities.provider,
		env_id: projectEnvironments.id,
		env_name: projectEnvironments.name,
		env_status: projectEnvironments.status,
	};
}

/** Maps a joined project row into the derived ProjectWithProvider shape. */
function toProject(r: {
	project: Project;
	cloud_provider: string | null;
	env_id: string | null;
	env_name: string | null;
	env_status: string | null;
}): ProjectWithProvider {
	return {
		...r.project,
		cloud_provider: r.cloud_provider ?? null,
		environment_stage: r.env_name ?? "development",
		status: r.env_status ?? "DRAFT",
		default_environment_id: r.env_id ?? null,
	};
}

/** All of the active org's projects (projects), newest first, each with its default environment. */
export async function getProjects(): Promise<ProjectWithProvider[]> {
	const actor = await authorize("view", { type: "project" });
	return withActorScope(actor, async (tx) => {
		const rows = await tx
			.select(projectSelect())
			.from(projects)
			.leftJoin(
				cloudIdentities,
				eq(projects.cloud_identity_id, cloudIdentities.id),
			)
			.leftJoin(
				projectEnvironments,
				and(
					eq(projectEnvironments.project_id, projects.id),
					eq(projectEnvironments.is_default, true),
				),
			)
			.orderBy(desc(projects.created_at));
		return rows.map(toProject);
	});
}

// ============================================================
// The org overview grid's row shape. Its reader is `queryProjectsPage` (lib/queries/projects.ts),
// one keyset page at a time.
// ============================================================

/** A source repo attached to a project, with a short `owner/repo` display label. */
export interface ProjectRepoRef {
	url: string;
	label: string;
}

/** A project list row enriched with its distinct source repositories (for the repo facet) plus the
 * default-environment rollup the overview card reads: configured services / add-ons, environment
 * count, and last-deploy time. */
export type ProjectListItem = ProjectWithProvider & {
	repositories: ProjectRepoRef[];
	/** Configured services in the default environment. */
	services_count: number;
	/** Installed add-ons in the default environment. */
	addons_count: number;
	/** Total environments on the project (default + others). */
	environments_count: number;
	/** When the default environment was last deployed (null = never provisioned). */
	last_deployed_at: Date | null;
};
