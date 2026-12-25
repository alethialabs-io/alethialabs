// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// RELEASING A RUNNER ALETHIA DEPLOYED (#9932, the org-delete canvas's "Release runner"). The runner's
// sibling of releasing an environment (./release.ts), and the same contract: Alethia stops managing
// the runner's infrastructure and destroys nothing. Its resources keep running, and billing, in the
// customer's cloud, and the person takes a handover bundle (the runner's tofu state and a README) to
// manage them themselves.
//
// What "stops managing" means for a runner: its `provisioning` moves from `deployed` to `registered`
// — the value that already means "the customer brought this runner and owns its infrastructure"
// (lib/db/schema/enums.ts). So it stops blocking the delete of its organization and the disconnect of
// its cloud account (lib/deletion/list.ts reads deployed runners only), Alethia can no longer update
// or destroy it (both refuse a runner that is not deployed), and it keeps claiming jobs as before
// until the customer removes it. The state object is KEPT in storage, untouched. No undo in beta.
//
// The release is BOUND to the bundle, as an environment's is: the dialog downloads it, the person
// sends its digest back, and this rebuilds the bundle and refuses a digest that does not match.
//
// Who may: `runner:release` (lib/authz/registry.ts, owner-only by default), checked by the caller.
// Only a person's own session releases a runner: there is no agent path to it, and the console's
// action refuses any other credential (app/server/actions/deletion.ts).

import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import { emitActionEvent } from "@/lib/alerts/emit";
import type { ResolvedScope } from "@/lib/authz/types";
import { PROVIDERS } from "@/lib/cloud-providers/generated/catalog";
import type { Db, Tx } from "@/lib/db";
import { authzActivityLog, cloudIdentities, jobs, runners } from "@/lib/db/schema";
import type { CloudProvider, RunnerProvisioning } from "@/lib/db/schema/enums";
import { storage } from "@/lib/storage";
import { runnerStateKey, TOFU_STATE_BUCKET } from "@/lib/storage/tofu-state";
import type { ReleaseActivityDetails } from "@/types/jsonb.types";
import { type HandoverFile, handoverBundle, runnerHandoverReadme } from "./handover";
import { type Handover, type ReleaseRequest, ReleaseRefusedError } from "./release";
import { countManagedInstances } from "./state-resources";

/** What a runner release reads about its runner. */
export interface RunnerReleaseSubject {
	runnerId: string;
	runnerName: string;
	/** Null for a managed runner, which is never the customer's to release. */
	provisioning: RunnerProvisioning | null;
	cloudIdentityId: string | null;
	provider: CloudProvider | null;
	accountName: string | null;
	/** Whether a DEPLOY, UPDATE or DESTROY_RUNNER job for it is queued or running. */
	lifecycleBusy: boolean;
}

/** The runner job types that write its state (`runners/{id}/tofu.tfstate`). */
const RUNNER_LIFECYCLE_JOB_TYPES = ["DEPLOY_RUNNER", "UPDATE_RUNNER", "DESTROY_RUNNER"] as const;

/** The job statuses that hold the runner's state: a job still to run, or running. */
const ACTIVE_JOB_STATUSES = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/** The predicate for an active lifecycle job of runner `runnerId` (its id is in the job's snapshot). */
function activeLifecycleJob(runnerId: string) {
	return and(
		inArray(jobs.job_type, [...RUNNER_LIFECYCLE_JOB_TYPES]),
		inArray(jobs.status, [...ACTIVE_JOB_STATUSES]),
		sql`${jobs.config_snapshot} ->> 'runner_id' = ${runnerId}`,
	);
}

/**
 * Reads runner `runnerId` of organization `orgId`, or null when it is not that organization's. Keyed
 * on both ids, so a service client never reads another organization's runner.
 */
export async function readRunnerReleaseSubject(
	db: Pick<Db, "select">,
	orgId: string,
	runnerId: string,
): Promise<RunnerReleaseSubject | null> {
	const [row] = await db
		.select({
			runnerId: runners.id,
			runnerName: runners.name,
			provisioning: runners.provisioning,
			cloudIdentityId: runners.cloud_identity_id,
		})
		.from(runners)
		.where(and(eq(runners.id, runnerId), eq(runners.org_id, orgId)))
		.limit(1);
	if (!row) return null;
	let provider: CloudProvider | null = null;
	let accountName: string | null = null;
	if (row.cloudIdentityId) {
		const [identity] = await db
			.select({ provider: cloudIdentities.provider, name: cloudIdentities.name })
			.from(cloudIdentities)
			.where(eq(cloudIdentities.id, row.cloudIdentityId))
			.limit(1);
		provider = identity?.provider ?? null;
		accountName = identity?.name ?? null;
	}
	const busy = await db.select({ id: jobs.id }).from(jobs).where(activeLifecycleJob(row.runnerId)).limit(1);
	return { ...row, provider, accountName, lifecycleBusy: busy.length > 0 };
}

/**
 * Why `subject` cannot be released right now, as the sentence to show, or null when it can. Only a
 * runner Alethia deployed has infrastructure Alethia manages; a lifecycle job holds its state.
 */
export function runnerReleaseRefusal(subject: RunnerReleaseSubject): string | null {
	if (subject.provisioning !== "deployed") {
		return "Alethia does not manage this runner's infrastructure, so there is nothing to release.";
	}
	if (subject.lifecycleBusy) {
		return "A job is deploying, updating or destroying this runner. Wait for it to finish before releasing.";
	}
	return null;
}

/**
 * Builds the handover bundle for `subject`: its tofu state as stored now and a README.
 * Byte-deterministic, so the digest the dialog showed can be checked when the release runs. An
 * ABSENT state hands over an empty one; one that exists and cannot be parsed throws, because a
 * bundle must never hand over a state nobody could read.
 */
export async function buildRunnerHandover(subject: RunnerReleaseSubject): Promise<Handover> {
	const raw = await storage.get(TOFU_STATE_BUCKET, runnerStateKey(subject.runnerId));
	const state = raw ?? new TextEncoder().encode("{}");
	const resources = countManagedInstances(JSON.parse(new TextDecoder().decode(state)));
	const readme = runnerHandoverReadme({
		ref: subject.runnerName,
		cloud: subject.provider ? PROVIDERS[subject.provider].shortName : "your cloud",
		account: subject.accountName,
		resources,
	});
	const files: HandoverFile[] = [
		{ path: "tofu.tfstate", content: state },
		{ path: "README.md", content: new TextEncoder().encode(readme) },
	];
	return {
		bundle: handoverBundle(files),
		resources,
		fileName: `${subject.runnerName}-runner-handover.tar.gz`.replace(/[^A-Za-z0-9._-]/g, "_"),
	};
}

/**
 * Releases runner `subject` for `actor`, inside transaction `tx`: rebuilds the bundle and checks its
 * digest, moves the runner from `deployed` to `registered` with a compare-and-set that also refuses
 * while a lifecycle job is active, and writes the Activity row with what was handed over — in the
 * same transaction, so a release with no record of it cannot happen.
 */
export async function releaseRunner(
	tx: Tx,
	actor: ResolvedScope,
	subject: RunnerReleaseSubject,
	request: ReleaseRequest,
): Promise<{ resources: number }> {
	const refusal = runnerReleaseRefusal(subject);
	if (refusal) throw new ReleaseRefusedError("conflict", refusal);
	const handover = await buildRunnerHandover(subject);
	if (handover.bundle.sha256 !== request.bundleSha256) {
		throw new ReleaseRefusedError(
			"stale_bundle",
			"The runner's state changed since you downloaded the handover bundle. Download it again, then release.",
		);
	}
	const moved = await tx
		.update(runners)
		.set({ provisioning: "registered" })
		.where(
			and(
				eq(runners.id, subject.runnerId),
				eq(runners.org_id, actor.orgId),
				eq(runners.provisioning, "deployed"),
				notExists(tx.select({ id: jobs.id }).from(jobs).where(activeLifecycleJob(subject.runnerId))),
			),
		)
		.returning({ id: runners.id });
	if (moved.length === 0) {
		throw new ReleaseRefusedError("conflict", "The runner changed while it was being released. Try again.");
	}
	const details: ReleaseActivityDetails = {
		kind: "release",
		reason: request.reason,
		resources: handover.resources,
		cloud_identity_id: subject.cloudIdentityId,
		bundle_sha256: handover.bundle.sha256,
		approval_id: request.approvalId,
	};
	await tx.insert(authzActivityLog).values({
		org_id: actor.orgId,
		actor_id: actor.userId,
		action: "release",
		resource_type: "runner",
		resource_id: subject.runnerId,
		resource_name: subject.runnerName,
		decision: true,
		details,
	});
	emitActionEvent(actor, "release", { type: "runner", id: subject.runnerId }, true);
	return { resources: handover.resources };
}
