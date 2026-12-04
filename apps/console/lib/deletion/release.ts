// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// RELEASING AN ENVIRONMENT (CON-L14, #6927; design signed off 2026-12-04). Alethia stops managing it
// and destroys nothing: its resources keep running, and billing, in the customer's cloud, and the
// person takes a handover bundle (./handover.ts) to manage them themselves. The environment becomes
// RELEASED for good — it is in no transition's from-set (lib/db/env-status.ts) — and the release is
// written to the Activity log with what was handed over. No undo in beta.
//
// The release is BOUND to the bundle: the dialog downloads it, the person sends its digest back with
// the release, and this rebuilds the bundle from the same inputs and refuses a digest that does not
// match. So nobody releases a state they never downloaded, or one that moved after they did.
//
// Who may: `project:release` (lib/authz/registry.ts), checked by the caller. A person releases with
// their own click; an agent's release is never immediate (it is answered `approval_required`, and a
// person holding the verb approves it — lib/approvals/binding.ts binds it to this same bundle).

import { and, eq } from "drizzle-orm";
import type { ResolvedScope } from "@/lib/authz/types";
import { emitActionEvent } from "@/lib/alerts/emit";
import { PROVIDERS } from "@/lib/cloud-providers/generated/catalog";
import type { Db, Tx } from "@/lib/db";
import { transitionEnv } from "@/lib/db/env-status";
import { authzActivityLog, cloudIdentities, projectEnvironments, projectFabrics, projects } from "@/lib/db/schema";
import type { CloudProvider, ProjectStatus } from "@/lib/db/schema/enums";
import { storage } from "@/lib/storage";
import { projectStateKey, TOFU_STATE_BUCKET } from "@/lib/storage/tofu-state";
import type { ReleaseActivityDetails } from "@/types/jsonb.types";
import { IN_FLIGHT_ENV_STATUSES } from "./blockers";
import { type HandoverBundle, type HandoverFile, handoverBundle, handoverReadme } from "./handover";
import { templateModule } from "./module-source";
import { countManagedInstances } from "./state-resources";

/** What a release reads about its environment. */
export interface ReleaseSubject {
	projectId: string;
	projectName: string;
	environmentId: string;
	environmentName: string;
	status: ProjectStatus;
	placementMode: string;
	iacVersion: string;
	cloudIdentityId: string | null;
	provider: CloudProvider | null;
	accountName: string | null;
}

/** `project/environment`: the typed confirmation, the CLI's ref and the Activity row's name. */
export function releaseRef(s: Pick<ReleaseSubject, "projectName" | "environmentName">): string {
	return `${s.projectName}/${s.environmentName}`;
}

/** Reads the environment `environmentId` of project `projectId`, or null when it is not that project's. */
export async function readReleaseSubject(
	db: Pick<Db, "select">,
	projectId: string,
	environmentId: string,
): Promise<ReleaseSubject | null> {
	const [row] = await db
		.select({
			projectId: projects.id,
			projectName: projects.project_name,
			environmentId: projectEnvironments.id,
			environmentName: projectEnvironments.name,
			status: projectEnvironments.status,
			placementMode: projectEnvironments.placement_mode,
			iacVersion: projects.iac_version,
			fabricIdentityId: projectFabrics.cloud_identity_id,
			projectIdentityId: projects.cloud_identity_id,
		})
		.from(projectEnvironments)
		.innerJoin(projects, eq(projects.id, projectEnvironments.project_id))
		.leftJoin(projectFabrics, eq(projectFabrics.id, projectEnvironments.fabric_id))
		.where(and(eq(projectEnvironments.id, environmentId), eq(projectEnvironments.project_id, projectId)))
		.limit(1);
	if (!row) return null;
	const cloudIdentityId = row.fabricIdentityId ?? row.projectIdentityId;
	let provider: CloudProvider | null = null;
	let accountName: string | null = null;
	if (cloudIdentityId) {
		const [identity] = await db
			.select({ provider: cloudIdentities.provider, name: cloudIdentities.name })
			.from(cloudIdentities)
			.where(eq(cloudIdentities.id, cloudIdentityId))
			.limit(1);
		provider = identity?.provider ?? null;
		accountName = identity?.name ?? null;
	}
	return {
		projectId: row.projectId,
		projectName: row.projectName,
		environmentId: row.environmentId,
		environmentName: row.environmentName,
		status: row.status,
		placementMode: row.placementMode,
		iacVersion: row.iacVersion,
		cloudIdentityId,
		provider,
		accountName,
	};
}

/**
 * Why `subject` cannot be released right now, as the sentence to show, or null when it can.
 * In flight: a runner holds the state lock. DESTROYED or RELEASED: nothing is left to hand over. A
 * shared placement: its state is its Fabric's, shared with every tenant, so it is not this
 * environment's to hand over alone.
 */
export function releaseRefusal(subject: ReleaseSubject): string | null {
	if (IN_FLIGHT_ENV_STATUSES.has(subject.status)) {
		return "A job is running on this environment. Wait for it to finish, or cancel it, before releasing.";
	}
	if (subject.status === "DESTROYED") return "This environment is destroyed. There is nothing left to release.";
	if (subject.status === "RELEASED") return "This environment is already released.";
	if (subject.placementMode !== "dedicated") {
		return "This environment shares its cluster with others. Release the environment that owns the cluster instead.";
	}
	return null;
}

/** The bundle for `subject`, built from its state as stored now and this console's template. */
export interface Handover {
	bundle: HandoverBundle;
	/** Managed resource instances in the state handed over. */
	resources: number;
	fileName: string;
}

/**
 * Builds the handover bundle for `subject`. Byte-deterministic for the same state and template, so
 * the digest the dialog showed can be checked again when the release runs.
 *
 * Throws when the state object exists and cannot be parsed: a bundle must never hand over a state
 * nobody could read. An ABSENT state hands over an empty one — a FAILED first plan, released so the
 * environment is not stuck.
 */
export async function buildHandover(subject: ReleaseSubject): Promise<Handover> {
	const raw = await storage.get(TOFU_STATE_BUCKET, projectStateKey(subject.projectId, subject.environmentId));
	const state = raw ?? new TextEncoder().encode("{}");
	const resources = countManagedInstances(JSON.parse(new TextDecoder().decode(state)));
	const { module, lock } = subject.provider ? templateModule(subject.provider) : { module: [], lock: null };
	const cloud = subject.provider ? PROVIDERS[subject.provider].shortName : "your cloud";
	const readme = handoverReadme({
		ref: releaseRef(subject),
		cloud,
		account: subject.accountName,
		resources,
		iacVersion: subject.iacVersion,
		moduleIncluded: module.length > 0,
	});
	const files: HandoverFile[] = [
		{ path: "tofu.tfstate", content: state },
		{ path: "README.md", content: new TextEncoder().encode(readme) },
		...module,
		...(lock ? [lock] : []),
	];
	return {
		bundle: handoverBundle(files),
		resources,
		fileName: `${subject.projectName}-${subject.environmentName}-handover.tar.gz`.replace(/[^A-Za-z0-9._-]/g, "_"),
	};
}

/** What a release needs beyond its environment: who, why, and the bundle they downloaded. */
export interface ReleaseRequest {
	reason: string;
	bundleSha256: string;
	/** The approval an agent's release runs under; null when a person released it directly. */
	approvalId: string | null;
}

/** Why a release was refused, typed so each edge answers in its own shape. */
export class ReleaseRefusedError extends Error {
	/** `conflict` for a state the release cannot run in; `stale_bundle` when the digest does not match. */
	readonly code: "conflict" | "stale_bundle";

	/** Builds the refusal. */
	constructor(code: "conflict" | "stale_bundle", message: string) {
		super(message);
		this.name = "ReleaseRefusedError";
		this.code = code;
	}
}

/**
 * Releases `subject` for `actor`, inside transaction `tx`: rebuilds the bundle and checks its digest,
 * moves the environment to RELEASED through the guarded CAS (`ENV_TRANSITIONS.release`), stamps
 * `released_at` / `released_by`, and writes the Activity row with what was handed over. The state
 * object is KEPT, read-only by status, so the bundle stays downloadable until the environment or its
 * project is deleted.
 *
 * `releasedBy` is the person: the actor for a person's own release, the approver for an agent's.
 */
export async function releaseEnvironment(
	tx: Tx,
	actor: ResolvedScope,
	subject: ReleaseSubject,
	request: ReleaseRequest,
	releasedBy: string,
): Promise<{ resources: number }> {
	const refusal = releaseRefusal(subject);
	if (refusal) throw new ReleaseRefusedError("conflict", refusal);
	const handover = await buildHandover(subject);
	if (handover.bundle.sha256 !== request.bundleSha256) {
		throw new ReleaseRefusedError(
			"stale_bundle",
			"The environment's state changed since you downloaded the handover bundle. Download it again, then release.",
		);
	}
	const moved = await transitionEnv(tx, subject.environmentId, "release", null, {
		orgId: actor.orgId,
		projectId: subject.projectId,
	});
	if (!moved) {
		throw new ReleaseRefusedError("conflict", "The environment changed while it was being released. Try again.");
	}
	await tx
		.update(projectEnvironments)
		.set({ released_at: new Date(), released_by: releasedBy, updated_at: new Date() })
		.where(eq(projectEnvironments.id, subject.environmentId));
	const details: ReleaseActivityDetails = {
		kind: "release",
		reason: request.reason,
		resources: handover.resources,
		cloud_identity_id: subject.cloudIdentityId,
		bundle_sha256: handover.bundle.sha256,
		approval_id: request.approvalId,
	};
	// Awaited and in the transaction, unlike the fire-and-forget recorder: an irreversible release with
	// no record of it must not happen, so a failed write rolls the release back.
	await tx.insert(authzActivityLog).values({
		org_id: actor.orgId,
		actor_id: actor.userId,
		action: "release",
		resource_type: "project",
		resource_id: subject.projectId,
		resource_name: releaseRef(subject),
		decision: true,
		details,
	});
	emitActionEvent(actor, "release", { type: "project", id: subject.projectId }, true);
	return { resources: handover.resources };
}
