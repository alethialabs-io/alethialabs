// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT AN ORGANIZATION DELETE LEAVES BEHIND (#6927). Deleting an organization goes through better-auth
// (`/organization/delete`), which removes the `organization` row and what has a foreign key to it
// (members, invitations, teams, billing). `projects.org_id` and `runners.org_id` carry NO foreign key
// to `organization` — they are a tenancy column, written by a trigger — so before this module every
// project of a deleted organization stayed in the database with its environments, designs and
// components, every self-operated runner row kept its token hash, and every tofu state object those
// rows named stayed in storage with nobody left who could address it. The design signed off on
// 2026-12-04 says the delete "removes acme, its projects, cloud accounts, members and history".
//
// WHY IT IS SAFE TO REMOVE. It runs only after the delete went through, and the delete runs only when
// nothing blocks it (./list.ts): no environment of any project holds resources Alethia manages, and
// no runner Alethia deployed holds any. Every state object removed is empty, or a RELEASED
// environment's read-only copy whose person downloaded it before the release ran.
//
// ORDER. AFTER better-auth answered the delete: better-auth holds deletion to the org's owner, so
// purging first would strip an admin's org of its projects and then be refused. A purge that fails
// after the delete leaves rows no one can reach, which is logged and does not report the delete as
// failed — the same rule ./state-copies.ts follows for a project.
//
// THE GAP BETWEEN THE CHECK AND THE PURGE. The blocker list is read before better-auth deletes the org,
// and a job can be enqueued, or claimed by a runner, between that read and this transaction. So the
// purge settles the org's jobs itself, inside its own transaction: every QUEUED job is CANCELLED
// (a runner's claim skips a row this transaction holds, so a cancelled job is never picked up), and
// then the jobs a runner already holds (CLAIMED, PROCESSING) and the environments mid-deploy or
// mid-destroy are read again. A project with one of those is DEFERRED: its rows and its state stay,
// so whatever that job creates in the cloud is still in a state object someone can read, and the
// deferral is named in the purge's Activity record. The same holds for the self-operated runners
// while a runner-lifecycle job is held. Nothing is orphaned in the cloud by the purge.
//
// THE RECORD. One `authz_activity_log` row, written in the same transaction, so it exists exactly
// when the purge committed. Counts only — no names, no ids of what went.
//
// GIT BOT CREDENTIALS. `git_bot_credentials.org_id` carries no foreign key either, so the org's GitLab
// and Bitbucket bot credentials are deleted in the same transaction. The console holds the only copy
// of a GitLab bot token, so after the commit it revokes each one, best effort, through
// revokeStoredGitlabTokens (lib/git/bot-token/store.ts): a revoke that fails is logged without the
// token and never fails the delete — the token then lapses at its expiry. A Bitbucket consumer has no
// revoke API; it is deleted in Bitbucket. The sealed secrets never leave this module.
//
// Cloud accounts (`cloud_identities`) are NOT removed here: disconnecting one has its own path
// (lib/cloud-providers/connections.ts) and is left to it.

import { and, eq, inArray, or, type SQL } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { authzActivityLog, gitBotCredentials, jobs, projectEnvironments, projects, runners } from "@/lib/db/schema";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";
import { log } from "@/lib/observability/log";
import { runnerStateKey } from "@/lib/storage/tofu-state";
import { revokeStoredGitlabTokens, type StoredGitlabToken } from "@/lib/git/bot-token/store";
import { projectStateKeys, removeStateCopies } from "./state-copies";

/** What a purge removed, what it cancelled, and what it left in place because a job still holds it. */
export interface OrganizationPurge {
	projectIds: string[];
	runnerIds: string[];
	stateKeys: string[];
	/** QUEUED jobs of the org the purge cancelled before any runner could claim them. */
	cancelledJobIds: string[];
	/** Projects kept, with their state, because a job holds one of their environments. */
	deferredProjectIds: string[];
	/** Self-operated runners kept, because a runner-lifecycle job of the org is held. */
	deferredRunnerIds: string[];
	/** The org's git bot credentials (GitLab and Bitbucket) the purge deleted. */
	gitBotCredentialIds: string[];
}

/** A purge, and the GitLab tokens of the bot credentials it deleted, to revoke after the commit. */
interface PurgeOutcome {
	purge: OrganizationPurge;
	gitlabTokens: StoredGitlabToken[];
}

/** Job statuses under which a runner holds the job: it may be changing the cloud right now. */
const HELD_JOB_STATUSES = ["CLAIMED", "PROCESSING"] as const;

/** Environment statuses under which a deploy or a destroy is running against the cloud. */
const RUNNING_ENV_STATUSES: ProjectStatus[] = ["PROVISIONING", "DESTROYING"];

/** Job types that act on a runner rather than on a project. */
const RUNNER_JOB_TYPES: ReadonlySet<string> = new Set(["DEPLOY_RUNNER", "UPDATE_RUNNER", "DESTROY_RUNNER"]);

/** The Activity action of a purge's record. */
export const ORG_PURGE_ACTION = "org.purge";

/** The reason line of a purge's Activity record: counts only. Pure, so a test reads what lands. */
export function purgeReason(purge: OrganizationPurge): string {
	const parts = [
		`${purge.projectIds.length} projects removed`,
		`${purge.runnerIds.length} runners removed`,
		`${purge.stateKeys.length} state objects removed`,
		`${purge.cancelledJobIds.length} queued jobs cancelled`,
		`${purge.gitBotCredentialIds.length} git bot credentials removed`,
	];
	if (purge.deferredProjectIds.length > 0 || purge.deferredRunnerIds.length > 0) {
		parts.push(
			`${purge.deferredProjectIds.length} projects and ${purge.deferredRunnerIds.length} runners kept: a job was running on them`,
		);
	}
	return parts.join(" · ");
}

/**
 * Withdraws, in transaction `tx`, every QUEUED job `ofOrg` selects (the `expire` event: QUEUED to
 * CANCELLED, before any runner claimed it) and returns their ids.
 */
async function withdrawQueuedJobsOf(tx: Tx, ofOrg: SQL | undefined): Promise<{ id: string }[]> {
	return tx
		.update(jobs)
		.set({ status: "CANCELLED", error_message: "Cancelled: the organization was deleted", completed_at: new Date() })
		.where(and(ofOrg, eq(jobs.status, "QUEUED")))
		.returning({ id: jobs.id });
}

/**
 * Deletes, in transaction `tx`, every project of organization `orgId` (their environments, Fabrics
 * and components cascade; jobs keep their history with a null project) and every self-operated
 * runner registered or deployed in it — except what a running job still holds (see the header).
 * Cancels the org's QUEUED jobs first, and writes the purge's Activity record as `actorId`. Returns
 * the state objects the deleted rows named, read before the delete because those rows cascade away.
 * Managed (fleet) runners are never touched.
 */
export async function purgeOrganizationRowsIn(
	tx: Tx,
	orgId: string,
	actorId: string = SYSTEM_ACTOR_ID,
): Promise<OrganizationPurge> {
	return (await purgeRowsIn(tx, orgId, actorId)).purge;
}

/**
 * The purge itself (see purgeOrganizationRowsIn), which also deletes the org's git bot credentials and
 * answers the GitLab tokens among them, sealed, so the caller can revoke them once the transaction
 * has committed.
 */
async function purgeRowsIn(tx: Tx, orgId: string, actorId: string): Promise<PurgeOutcome> {
	const orgProjects = await tx.select({ id: projects.id }).from(projects).where(eq(projects.org_id, orgId));
	const orgRunners = await tx
		.select({ id: runners.id })
		.from(runners)
		.where(and(eq(runners.org_id, orgId), eq(runners.operator, "self")));
	const allProjectIds = orgProjects.map((p) => p.id);
	const ofOrg =
		allProjectIds.length > 0 ? or(eq(jobs.org_id, orgId), inArray(jobs.project_id, allProjectIds)) : eq(jobs.org_id, orgId);

	// 1. Nothing queued may start once its project is gone. A runner claims with FOR UPDATE SKIP
	//    LOCKED, so a row this UPDATE holds is skipped, and is CANCELLED by the time the lock goes.
	const cancelled = await withdrawQueuedJobsOf(tx, ofOrg);

	// 2. What a runner already holds, read AFTER the cancel, so a claim that won the race is seen.
	const held = await tx
		.select({ projectId: jobs.project_id, jobType: jobs.job_type })
		.from(jobs)
		.where(and(ofOrg, inArray(jobs.status, [...HELD_JOB_STATUSES])));
	const running =
		allProjectIds.length > 0
			? await tx
					.select({ projectId: projectEnvironments.project_id })
					.from(projectEnvironments)
					.where(
						and(
							inArray(projectEnvironments.project_id, allProjectIds),
							inArray(projectEnvironments.status, RUNNING_ENV_STATUSES),
						),
					)
			: [];
	const deferred = new Set<string>();
	for (const row of [...held, ...running]) {
		if (row.projectId && allProjectIds.includes(row.projectId)) deferred.add(row.projectId);
	}
	const runnerJobHeld = held.some(
		(row) => row.projectId === null && RUNNER_JOB_TYPES.has(row.jobType),
	);

	const projectIds = allProjectIds.filter((id) => !deferred.has(id));
	const runnerIds = runnerJobHeld ? [] : orgRunners.map((r) => r.id);
	const keys = new Set<string>();
	// One after the other: every read runs on the transaction's one connection.
	for (const id of projectIds) {
		for (const key of await projectStateKeys(tx, id)) keys.add(key);
	}
	for (const id of runnerIds) keys.add(runnerStateKey(id));
	if (projectIds.length > 0) await tx.delete(projects).where(inArray(projects.id, projectIds));
	if (runnerIds.length > 0) await tx.delete(runners).where(inArray(runners.id, runnerIds));
	// No job reads a bot credential while it runs (the mint is per request), so none is deferred.
	const removedCredentials = await tx
		.delete(gitBotCredentials)
		.where(eq(gitBotCredentials.org_id, orgId))
		.returning({
			id: gitBotCredentials.id,
			provider: gitBotCredentials.provider,
			host: gitBotCredentials.host,
			secret: gitBotCredentials.secret,
		});

	const purge: OrganizationPurge = {
		projectIds,
		runnerIds,
		stateKeys: [...keys],
		cancelledJobIds: cancelled.map((j) => j.id),
		deferredProjectIds: allProjectIds.filter((id) => deferred.has(id)),
		deferredRunnerIds: runnerJobHeld ? orgRunners.map((r) => r.id) : [],
		gitBotCredentialIds: removedCredentials.map((c) => c.id),
	};
	await tx.insert(authzActivityLog).values({
		org_id: orgId,
		actor_id: actorId,
		action: ORG_PURGE_ACTION,
		resource_type: "org",
		resource_id: orgId,
		resource_name: null,
		decision: true,
		reason: purgeReason(purge),
	});
	const gitlabTokens = removedCredentials
		.filter((c) => c.provider === "gitlab")
		.map((c) => ({ host: c.host, secret: c.secret }));
	return { purge, gitlabTokens };
}

/**
 * Revokes, best effort, the GitLab tokens of the bot credentials a committed purge of `orgId` deleted.
 * Never throws, and logs no token: the org is already gone, and an unrevoked token lapses at its expiry.
 */
async function revokePurgedGitlabTokens(orgId: string, tokens: readonly StoredGitlabToken[]): Promise<void> {
	if (tokens.length === 0) return;
	try {
		const confirmed = await revokeStoredGitlabTokens(tokens);
		if (confirmed < tokens.length) {
			log.warn("deletion: a deleted organization's GitLab bot tokens were not all revoked; they lapse at their expiry", {
				orgId,
				removed: tokens.length,
				revoked: confirmed,
			});
		}
	} catch (error) {
		log.warn("deletion: a deleted organization's GitLab bot tokens were not revoked; they lapse at their expiry", {
			orgId,
			removed: tokens.length,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

/**
 * Purges what organization `orgId` left behind once its delete went through: its project and runner
 * rows and its git bot credentials in one transaction, then — best effort — the GitLab tokens of those
 * credentials, then the state objects the rows named. Never throws — the organization is
 * already gone, so a failure here is logged with the org id, not reported as a failed delete. What
 * it deferred is logged too, so an operator can finish it once the job that held it has ended.
 */
export async function purgeDeletedOrganization(
	db: Pick<Db, "transaction">,
	orgId: string,
	removeStates: (keys: readonly string[]) => Promise<void> = removeStateCopies,
	actorId: string = SYSTEM_ACTOR_ID,
): Promise<OrganizationPurge | null> {
	let outcome: PurgeOutcome;
	try {
		outcome = await db.transaction((tx) => purgeRowsIn(tx, orgId, actorId));
	} catch (error) {
		log.error("deletion: a deleted organization's projects and runners were not removed", {
			orgId,
			error: String(error),
		});
		return null;
	}
	const { purge, gitlabTokens } = outcome;
	await revokePurgedGitlabTokens(orgId, gitlabTokens);
	if (purge.deferredProjectIds.length > 0 || purge.deferredRunnerIds.length > 0) {
		log.warn("deletion: a deleted organization's purge kept rows a running job holds", {
			orgId,
			deferredProjectIds: purge.deferredProjectIds,
			deferredRunnerIds: purge.deferredRunnerIds,
		});
	}
	await removeStates(purge.stateKeys);
	return purge;
}
