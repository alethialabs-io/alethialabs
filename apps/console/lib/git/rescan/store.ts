// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database side of a re-scan on push (GIT-G12).
//
// SERVICE ROLE, KEYED BY ROWS THE CALLER RESOLVED, as the sync's store is (lib/git/sync/store.ts): a
// push arrives with no user, and a scan's end arrives from the runner. A push names a repository the
// dispatcher re-checked against the installation (lib/git/webhooks/dispatch.ts), and every read below
// carries the installation's org as a predicate on BOTH the source row and its project; a scan's end
// reads only rows of the scan job's own org.

import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	cloudIdentities,
	designProposals,
	gitInstallationRepos,
	gitInstallations,
	jobs,
	projectSourceRepos,
	projects,
} from "@/lib/db/schema";
import { isPlacementProvider, type ProposalPlacement } from "@/lib/proposals/contract";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { RescanRecord } from "@/types/jsonb.types";
import { rescanScanStoredKey } from "./keys";
import { stackSignature } from "./stack";

/** A source repository of a project, as a re-scan decides over it. */
export interface RescanSource {
	sourceId: string;
	projectId: string;
	orgId: string;
	repoUrl: string;
	/** The branch the source follows; null is the repository's default branch. */
	ref: string | null;
	scanPath: string;
	lastScannedSha: string | null;
	rescanOnPush: boolean;
	managementMode: "ui" | "git";
	/** True once the project's design file has synced at least once: a re-scan pull request needs a base. */
	synced: boolean;
	defaultBranch: string;
	/** The installation the source is reached through: whose installer the loop acts as. */
	gitInstallationId: string;
}

/** The columns {@link RescanSource} is read from. */
const sourceColumns = {
	sourceId: projectSourceRepos.id,
	projectId: projectSourceRepos.project_id,
	orgId: projects.org_id,
	repoUrl: projectSourceRepos.repo_url,
	ref: projectSourceRepos.ref,
	scanPath: projectSourceRepos.scan_path,
	lastScannedSha: projectSourceRepos.last_scanned_sha,
	rescanOnPush: projects.rescan_on_push,
	managementMode: projects.management_mode,
	lastSyncedSha: projects.last_synced_sha,
	defaultBranch: gitInstallationRepos.default_branch,
	gitInstallationId: gitInstallationRepos.git_installation_id,
};

/** A joined row as read. */
interface SourceRow {
	sourceId: string;
	projectId: string;
	orgId: string | null;
	repoUrl: string;
	ref: string | null;
	scanPath: string;
	lastScannedSha: string | null;
	rescanOnPush: boolean;
	managementMode: "ui" | "git";
	lastSyncedSha: string | null;
	defaultBranch: string;
	gitInstallationId: string;
}

/** A joined row as a {@link RescanSource}, or null when the project has no org. */
function sourceOf(row: SourceRow): RescanSource | null {
	if (row.orgId === null) return null;
	return {
		sourceId: row.sourceId,
		projectId: row.projectId,
		orgId: row.orgId,
		repoUrl: row.repoUrl,
		ref: row.ref,
		scanPath: row.scanPath,
		lastScannedSha: row.lastScannedSha,
		rescanOnPush: row.rescanOnPush,
		managementMode: row.managementMode,
		synced: row.lastSyncedSha !== null,
		defaultBranch: row.defaultBranch,
		gitInstallationId: row.gitInstallationId,
	};
}

/** The base query: a source joined to its project and the live installation repository it is reached through. */
function sourcesWhere(where: ReturnType<typeof and>) {
	return getServiceDb()
		.select(sourceColumns)
		.from(projectSourceRepos)
		.innerJoin(projects, eq(projects.id, projectSourceRepos.project_id))
		.innerJoin(
			gitInstallationRepos,
			and(eq(gitInstallationRepos.id, projectSourceRepos.installation_repo_id), isNull(gitInstallationRepos.removed_at)),
		)
		.innerJoin(
			gitInstallations,
			and(
				eq(gitInstallations.id, gitInstallationRepos.git_installation_id),
				eq(gitInstallations.org_id, projects.org_id),
				eq(gitInstallations.status, "active"),
			),
		)
		.where(where);
}

/** Every source reached through installation repository `repoRowId` whose project belongs to `orgId`. */
export async function findSourcesByRepository(repoRowId: string, orgId: string): Promise<RescanSource[]> {
	const rows = await sourcesWhere(
		and(
			eq(projectSourceRepos.installation_repo_id, repoRowId),
			eq(projectSourceRepos.org_id, orgId),
			eq(projects.org_id, orgId),
		),
	);
	return rows.flatMap((r) => sourceOf(r) ?? []);
}

/** Every App-reached source of `orgId` cloned from `repoUrl` — the candidates a scan's end is matched against. */
export async function findSourcesByUrl(orgId: string, repoUrl: string): Promise<RescanSource[]> {
	const rows = await sourcesWhere(
		and(eq(projectSourceRepos.repo_url, repoUrl), eq(projectSourceRepos.org_id, orgId), eq(projects.org_id, orgId)),
	);
	return rows.flatMap((r) => sourceOf(r) ?? []);
}

/** The statuses of a job that has not ended. */
const OUTSTANDING = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/**
 * True when a re-scan of `source`, queued by `userId`, has not ended yet: an ANALYZE_REPO job of the
 * org whose stored key is the re-scan key of that source at the commit it scans.
 */
export async function hasOutstandingRescan(userId: string, source: RescanSource): Promise<boolean> {
	const rows = await getServiceDb()
		.select({ key: jobs.idempotency_key, snapshot: jobs.config_snapshot })
		.from(jobs)
		.where(
			and(
				eq(jobs.org_id, source.orgId),
				eq(jobs.user_id, userId),
				eq(jobs.job_type, "ANALYZE_REPO"),
				inArray(jobs.status, [...OUTSTANDING]),
				sql`${jobs.config_snapshot}->>'repo_url' = ${source.repoUrl}`,
			),
		);
	return rows.some((row) => {
		const ref = row.snapshot.ref;
		return (
			typeof ref === "string" &&
			row.key === rescanScanStoredKey(source.orgId, userId, source.projectId, source.sourceId, ref)
		);
	});
}

/** Records that `source` was scanned at `sha`: a push whose head is that commit needs no re-scan. */
export async function recordScannedSha(source: RescanSource, sha: string): Promise<void> {
	await getServiceDb()
		.update(projectSourceRepos)
		.set({ last_scanned_sha: sha, updated_at: new Date() })
		.where(and(eq(projectSourceRepos.id, source.sourceId), eq(projectSourceRepos.org_id, source.orgId)));
}

/** Records what re-scan job `jobId` came to, beside what the runner posted. */
export async function recordRescan(jobId: string, record: RescanRecord): Promise<void> {
	await getServiceDb()
		.update(jobs)
		.set({
			execution_metadata: sql`coalesce(${jobs.execution_metadata}, '{}'::jsonb) || jsonb_build_object('rescan'::text, ${JSON.stringify(record)}::jsonb)`,
		})
		.where(eq(jobs.id, jobId));
}

/**
 * The stack signature `source` was last inferred with, before job `beforeJobId`: the latest re-scan
 * of it that recorded one, or else the inference of the proposal the project was created from. Null
 * when neither exists — the first re-scan is then the baseline.
 */
export async function previousSignature(source: RescanSource, beforeJobId: string): Promise<string[] | null> {
	const db = getServiceDb();
	const [before] = await db.select({ createdAt: jobs.created_at }).from(jobs).where(eq(jobs.id, beforeJobId)).limit(1);
	const rescans = await db
		.select({ meta: jobs.execution_metadata })
		.from(jobs)
		.where(
			and(
				eq(jobs.org_id, source.orgId),
				eq(jobs.job_type, "ANALYZE_REPO"),
				sql`${jobs.execution_metadata}->'rescan'->>'source_id' = ${source.sourceId}`,
				sql`(${jobs.execution_metadata}->'rescan'->'signature') is not null`,
				before ? lt(jobs.created_at, before.createdAt) : sql`true`,
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	const recorded = rescans[0]?.meta?.rescan?.signature;
	if (recorded) return recorded;

	const proposals = await db
		.select({ stacks: designProposals.inferred_stacks })
		.from(designProposals)
		.where(and(eq(designProposals.project_id, source.projectId), eq(designProposals.org_id, source.orgId)))
		.orderBy(desc(designProposals.created_at))
		.limit(1);
	const inference = proposals[0]?.stacks.find((s) => s.repo_url === source.repoUrl && s.scan_path === source.scanPath);
	return inference ? stackSignature(inference.stack) : null;
}

/** What a re-scan's end needs of the project at that moment. */
export interface RescanProject {
	rescanOnPush: boolean;
	placement: ProposalPlacement | null;
}

/** The project's opt-in and the placement its proposal is shaped for: its cloud account and region. */
export async function readRescanProject(projectId: string, orgId: string): Promise<RescanProject | null> {
	const [row] = await getServiceDb()
		.select({
			rescanOnPush: projects.rescan_on_push,
			region: projects.region,
			identityId: projects.cloud_identity_id,
			provider: cloudIdentities.provider,
		})
		.from(projects)
		// The project's own account, in the project's own org. Only its provider is read — never its
		// credentials — and only to shape the proposal's payloads for that cloud.
		.leftJoin(
			cloudIdentities,
			and(eq(cloudIdentities.id, projects.cloud_identity_id), eq(cloudIdentities.org_id, projects.org_id)),
		)
		.where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
		.limit(1);
	if (!row) return null;
	const placement =
		row.identityId !== null && isPlacementProvider(row.provider)
			? { identity_id: row.identityId, provider: row.provider, region: row.region }
			: null;
	return { rescanOnPush: row.rescanOnPush, placement };
}

/** Where a source's branch head is read: its repository and the App that installed it. */
export interface SourceRepository {
	repo: GitRepoRef;
	registrationId: string | null;
}

/** The repository source `source` is reached through, when its installation is still active and the org's. */
export async function readSourceRepository(source: RescanSource): Promise<SourceRepository | null> {
	const [row] = await getServiceDb()
		.select({
			fullName: gitInstallationRepos.full_name,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			installationId: gitInstallations.installation_id,
			registrationId: gitInstallations.registration_id,
		})
		.from(projectSourceRepos)
		.innerJoin(
			gitInstallationRepos,
			and(eq(gitInstallationRepos.id, projectSourceRepos.installation_repo_id), isNull(gitInstallationRepos.removed_at)),
		)
		.innerJoin(
			gitInstallations,
			and(
				eq(gitInstallations.id, gitInstallationRepos.git_installation_id),
				eq(gitInstallations.org_id, source.orgId),
				eq(gitInstallations.status, "active"),
			),
		)
		.where(and(eq(projectSourceRepos.id, source.sourceId), eq(projectSourceRepos.org_id, source.orgId)))
		.limit(1);
	if (!row) return null;
	const [owner, name] = row.fullName.split("/");
	return {
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
	};
}

/**
 * Stamps a live repository row as pushed to at `at`, on the service role: the webhook runs before any
 * user is known, and the dispatcher has already re-checked that the row belongs to the delivery's
 * installation. A later stamp never moves it back.
 */
export async function stampRepositoryPushed(repoRowId: string, at: Date): Promise<void> {
	await getServiceDb()
		.update(gitInstallationRepos)
		.set({ pushed_at: sql`greatest(${gitInstallationRepos.pushed_at}, ${at.toISOString()}::timestamptz)` })
		.where(eq(gitInstallationRepos.id, repoRowId));
}
