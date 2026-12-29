// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { and, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getServiceDb } from "@/lib/db";
import { ENV_ID_COLUMN, tornDownSql } from "@/lib/db/env-status";
import type { EnvironmentStage } from "@/lib/db/schema/enums";
import {
	applyApprovals,
	cliServiceTokens,
	cloudIdentities,
	environmentDrift,
	environmentSecurity,
	jobs,
	member,
	oauthClient,
	projectAddons,
	projectEnvironments,
	projects,
	runners,
	user,
} from "@/lib/db/schema";
import {
	type KeysetListPage,
	type KeysetPageRequest,
	keysetAfter,
	keysetFetchLimit,
	keysetListPage,
	keysetOrderBy,
	keysetPage,
	keysetSortKey,
} from "./keyset";
import type { PlanCounts } from "./approvals";
import { countsOf, planCountsSqlOf } from "./plan-counts";
import type {
	DriftDetail,
	ExecutionMetadata,
	SignedReceipt,
	VerifyOverrideInput,
	VerifyReport,
	VerifyStatus,
	VerifySummary,
} from "@/types/jsonb.types";

// The org-wide "keep proving it" roll-up behind the Evidence surface. Read-only over
// existing tables — no new state. Per environment we surface the latest verification
// report + signed receipt (from the most recent PLAN/DEPLOY job's elench result), the
// current drift posture (environment_drift, incl. per-resource details), and the latest
// security posture (environment_security); org-wide we read the IN-FORCE verification waivers
// (jobs.verify_override) the posture needs. The full waiver log — expired ones included — is NOT
// part of the roll-up: it is a list of its own, paged through the keyset contract by
// {@link queryEvidenceWaiversPage} (#7488; it used to ride along here capped at 100 rows, so waiver
// 101 and later were unreachable). All service-path with an explicit org_id filter, since
// the service role bypasses RLS.
//
// EVIDENCE FOLLOWS PROJECT VISIBILITY. Every row belongs to a project, and the roll-up holds only
// the projects in `projectIds` — the reader's PDP answer for `view` on `project`, which the caller
// passes in (lib/rpc/procedures/evidence.ts). That set is intersected with the org's own projects
// here (`projects.org_id = orgId` on every pass), so an id outside the org reads nothing even if
// it were in the set. A waiver recorded on a job with no project and no environment is org-wide,
// as an org-level job is (the job visibility rule, #6121).

/** The latest verification verdict for an environment, from its most recent PLAN/DEPLOY job. */
export interface EvidenceVerify {
	/** The job whose Plan tab renders the full report + downloadable signed receipt. */
	jobId: string;
	/** Whether that job was a plan or a deploy: a stopped PLAN changed nothing; a DEPLOY applied. */
	jobType: "PLAN" | "DEPLOY";
	verdict: VerifyStatus;
	/** When the report was produced (job creation time, ISO). */
	evaluatedAt: string;
	/** A signed evidence receipt was sealed to this report. */
	hasReceipt: boolean;
	summary: VerifySummary | null;
	/** The full per-control elench report — powers the drawer's Report tab in-place. */
	report: VerifyReport;
	/** The signed evidence receipt sealed to this report, if any (drawer Receipt tab). */
	receipt: SignedReceipt | null;
	/**
	 * The plan this job ran, as the job itself records it — who started it, its digest and what it
	 * changes — so a stopped attempt's Planned step can say as much as an apply's. Absent on a payload
	 * read before it was added.
	 */
	plan?: EvidencePlan | null;
	/** The plan digest the job recorded (`jobs.plan_sha256`); null when it recorded none. */
	planSha?: string | null;
}

/**
 * The apply that is IN FORCE for an environment: its most recent successful DEPLOY that sealed a
 * receipt (S1). It is what runs now, whatever has been tried since — a later plan that stopped on a
 * failed check changed nothing, so the chain behind it still holds. Null when nothing has been applied
 * with a receipt.
 */
export interface EvidenceApplied extends EvidenceVerify {
	jobType: "DEPLOY";
	receipt: SignedReceipt;
	/** When the apply finished (else when it was created). */
	appliedAt: string;
	/** The name of the person whose deploy it was, when it was a person's. */
	appliedBy: string | null;
	/** Who operates the runner that applied it: Alethia (`managed`) or the organization (`self`); absent when unknown. */
	runnerOperator?: "managed" | "self" | null;
	/**
	 * The approval that admitted the apply (S5), when one did. A console deploy needs none (deploy
	 * permission is the gate), so `null` is the common case and says only that none was recorded.
	 */
	approval: EvidenceApproval | null;
	/**
	 * The plan the apply ran (S5): its job, who planned it, when, and what it changed. Null when the
	 * deploy names no plan of this org; absent on a payload read before it was added.
	 */
	plan?: EvidencePlan | null;
}

/** Who approved an apply, whose request it was, and through which client it was asked. */
export interface EvidenceApproval {
	approvedBy: string | null;
	decidedAt: string | null;
	/** The person the request was made for. */
	requestedBy?: string | null;
	/**
	 * How the request was made: `agent` (a registered agent client, named in `client`), `token` (a
	 * service token, named), `cli`, `console`, or another credential the schema names, verbatim.
	 */
	via?: string;
	/** The agent client's or the service token's name, when the request came through one. */
	client?: string | null;
}

/** The plan job an apply ran. */
export interface EvidencePlan {
	jobId: string;
	by: string | null;
	at: string;
	/** The plan's resource counts; null when it stored no readable plan. */
	counts: PlanCounts | null;
}

/** How a request's credential reads in a chain step. */
function viaOf(credential: string | null): string {
	if (credential === "agent_oauth" || credential === "agent_in_app") return "agent";
	if (credential === "service_token") return "token";
	if (credential === "cli_session") return "cli";
	if (credential === "session" || credential === null) return "console";
	return credential;
}

/** The current drift posture for an environment (latest DETECT_DRIFT scan). */
export interface EvidenceDrift {
	inSync: boolean;
	drifted: number;
	scannedAt: string;
	/** Per-resource drift (address/type/kind) — powers the drawer's Drift tab in-place. */
	details: DriftDetail[];
}

/** The current security posture for an environment (latest Trivy scan; L9). `scanned=false`
 * when Trivy-Operator isn't installed. */
export interface EvidenceSecurity {
	critical: number;
	high: number;
	medium: number;
	low: number;
	scanned: boolean;
	scannedAt: string;
	/** Number of VulnerabilityReports that fed the aggregate (a credibility signal). */
	reportCount: number;
}

/** One environment row in the org posture table. */
export interface EvidenceEnvRow {
	projectId: string;
	projectName: string;
	projectSlug: string | null;
	environmentId: string;
	environmentName: string;
	stage: EnvironmentStage;
	/** Cloud provider for the row's logo — the connected identity's provider, falling
	 * back to the verify report's detected provider ("mixed" for multi-cloud plans). */
	provider: string | null;
	/** The environment's region (its own, or the project's when it inherits). */
	region: string;
	/** Null when the env has never been verified (a PLAN/DEPLOY carrying a report). */
	verify: EvidenceVerify | null;
	/** The apply in force (S1); absent when it was not read, null when nothing was applied with a receipt. */
	applied?: EvidenceApplied | null;
	/** Null when the env has never been drift-scanned. */
	drift: EvidenceDrift | null;
	/** Null when the env has never had a security scan recorded. */
	security: EvidenceSecurity | null;
	/**
	 * True when the environment was torn down — a DESTROY succeeded with no DEPLOY since, or it was
	 * marked destroyed. Its drift and security postures are then not read: they describe
	 * infrastructure that no longer exists (beta-r3, 2026-12-21). Absent when it was not read.
	 */
	destroyed?: boolean;
	/**
	 * Whether the environment has the scanner its Security posture comes from — the Trivy Operator
	 * add-on (`lib/addons/catalog.ts`). Scanning is opt-in on every plan, so "Not scanned" over an
	 * environment without it says WHY (beta run 2026-12-21). Absent when it was not read.
	 */
	securityScanner?: "installed" | "absent";
}

/** The catalog id of the add-on whose VulnerabilityReports the Security posture rolls up. */
const SECURITY_SCANNER_ADDON = "trivy-operator";

/** A recorded verification waiver (an authorized, time-boxed control override). */
export interface EvidenceWaiver {
	jobId: string;
	/** The environment the exception's deploy ran in; null for an org-level job. */
	environmentId: string | null;
	projectName: string | null;
	environmentName: string | null;
	controls: string[];
	reason: string;
	by: string;
	/** The name of the person `by` names, when it is a member's id; null for a CLI-recorded name or a gone account. */
	byName?: string | null;
	/** RFC3339 expiry, or null for an open-ended waiver. */
	expiry: string | null;
	/** Still in force: not ended, and no expiry or one that parses and is in the future (`waiverInForce`). */
	active: boolean;
	createdAt: string;
	/** When someone ended it early, and their note; absent while it was not ended. */
	ended?: { at: string; by: string; note: string | null };
}

/** Headline counters for the Evidence surface. */
export interface EvidenceSummary {
	environments: number;
	verified: number;
	warning: number;
	failing: number;
	notEvaluable: number;
	/** Environments with no verification on record yet. */
	unverified: number;
	inSync: number;
	drifted: number;
	/** Environments never drift-scanned. */
	driftUnknown: number;
	activeWaivers: number;
	/** Σ critical + high vulnerabilities across scanned environments. */
	criticalHighVulns: number;
	/** Environments with no Trivy scan on record. */
	securityUnknown: number;
}

/** One row of the recorded-waivers list: a waiver, keyed by its job for the keyset contract. */
export interface EvidenceWaiverRow extends EvidenceWaiver {
	/** The job that carried the override (= `jobId`) — the list's keyset tiebreaker and row key. */
	id: string;
}

/** One page of the recorded-waivers list. No facets: the list has no filter bar. */
export type EvidenceWaiversPage = KeysetListPage<EvidenceWaiverRow, null>;

export interface OrgEvidence {
	rows: EvidenceEnvRow[];
	/**
	 * The waivers IN FORCE now (no expiry, or one in the future), newest first — every one, uncapped.
	 * What the posture needs: the `waived` status facet, the drawer's per-environment list and the
	 * `activeWaivers` counter. The bound is the waivers that are in force, which expire; the whole log
	 * (expired included) is {@link queryEvidenceWaiversPage}'s.
	 */
	waivers: EvidenceWaiver[];
	summary: EvidenceSummary;
}

/** `col IN (ids)`, or a predicate that matches nothing for an empty set. */
function inIds(col: Parameters<typeof inArray>[0], ids: readonly string[]): SQL {
	return ids.length > 0 ? inArray(col, [...ids]) : sql`false`;
}

/** The visible projects AS PROJECTS OF `orgId` — the pair every pass of the roll-up joins through. */
function visibleProjectOf(orgId: string, projectIds: readonly string[]): SQL | undefined {
	return and(eq(projects.org_id, orgId), inIds(projects.id, projectIds));
}

/** A waiver's `expiry` as stored: free text from the CLI, RFC3339 by contract but not by type. */
const overrideExpiry = sql`(${jobs.verify_override} ->> 'expiry')`;

/**
 * Whether a waiver is in force NOW, decided in SQL so the roll-up can read only the in-force ones and
 * the list can show the same verdict. No (or an empty) expiry is open-ended: in force. An expiry that
 * does not parse as a timestamp is NOT in force (the old in-memory check read it the same way:
 * `new Date("junk") > now` is false). `CASE`, not `AND`: Postgres does not promise to evaluate an
 * `AND`'s operands in order, and the cast raises on a value that does not parse; a `CASE` arm runs
 * only when its condition held. `pg_input_is_valid` is Postgres 16+; every deployment runs 17.
 * An exception someone ENDED (`ended_at` set, `endExceptionAction`) is not in force from then on,
 * whatever its expiry says: ending is a one-way door, as the runner's `Override.Covers` reads it.
 */
const waiverInForce = sql<boolean>`(case
	when coalesce(${jobs.verify_override} ->> 'ended_at', '') <> '' then false
	when coalesce(${overrideExpiry}, '') = '' then true
	when pg_input_is_valid(${overrideExpiry}, 'timestamptz') then (${overrideExpiry})::timestamptz > now()
	else false
end)`;

/**
 * Whether a waiver was in force at `at` (an "as of" read, SPEC §2.6): recorded by then, not ended by
 * then, and with no expiry or one after it. The same `CASE` guard as {@link waiverInForce}.
 */
function waiverInForceAt(at: Date): SQL<boolean> {
	const iso = at.toISOString();
	return sql<boolean>`(case
	when ${jobs.created_at} > ${iso}::timestamptz then false
	when coalesce(${jobs.verify_override} ->> 'ended_at', '') <> ''
		and pg_input_is_valid(${jobs.verify_override} ->> 'ended_at', 'timestamptz')
		and (${jobs.verify_override} ->> 'ended_at')::timestamptz <= ${iso}::timestamptz then false
	when coalesce(${overrideExpiry}, '') = '' then true
	when pg_input_is_valid(${overrideExpiry}, 'timestamptz') then (${overrideExpiry})::timestamptz > ${iso}::timestamptz
	else false
end)`;
}

/**
 * The waiver scope: jobs of `orgId` carrying an override, on a visible project — or org-level (no
 * project AND no environment), as an org-level job is visible org-wide (the job visibility rule,
 * #6121). Joined to `projects` (left), which this predicate reads.
 */
function waiverScope(orgId: string, projectIds: readonly string[]): SQL | undefined {
	return and(
		eq(jobs.org_id, orgId),
		isNotNull(jobs.verify_override),
		or(visibleProjectOf(orgId, projectIds), and(isNull(jobs.project_id), isNull(jobs.environment_id))),
	);
}

/** Who recorded a waiver, by the member id the console stores in `verify_override.by`. */
const waiverOwner = alias(user, "waiver_owner");

/**
 * Joins a waiver read to the member its override names: the person whose id `by` holds, and only when
 * they are a member of the job's organization (none when `by` is not this org's member's id).
 */
export const waiverOwnerJoin = and(
	sql`${waiverOwner.id}::text = (${jobs.verify_override} ->> 'by')`,
	sql`exists (select 1 from ${member} where ${member.userId} = ${waiverOwner.id} and ${member.organizationId} = ${jobs.org_id})`,
);

/** The projection both waiver reads select: the override, its labels, its time and its verdict. */
const waiverColumns = {
	ownerName: waiverOwner.name,
	jobId: jobs.id,
	environmentId: jobs.environment_id,
	override: jobs.verify_override,
	projectName: projects.project_name,
	environmentName: projectEnvironments.name,
	createdAt: jobs.created_at,
	active: waiverInForce,
};

/** A waiver read's row, as {@link waiverColumns} selects it. */
interface WaiverRead {
	jobId: string;
	environmentId: string | null;
	override: VerifyOverrideInput | null;
	projectName: string | null;
	environmentName: string | null;
	createdAt: Date;
	active: boolean;
	ownerName: string | null;
}

/**
 * Shapes a waiver read's row. The scope requires a non-null override, so `override` is never null in
 * practice; the column is nullable in the schema, and a null one renders as an empty waiver rather
 * than being dropped, which would shift a keyset page's row count under its cursor.
 */
function toWaiver(w: WaiverRead): EvidenceWaiver {
	const o = w.override;
	return {
		jobId: w.jobId,
		environmentId: w.environmentId,
		projectName: w.projectName,
		environmentName: w.environmentName,
		controls: o?.controls ?? [],
		reason: o?.reason ?? "",
		by: o?.by ?? "",
		byName: w.ownerName ?? null,
		expiry: o?.expiry ? o.expiry : null,
		active: w.active,
		createdAt: w.createdAt.toISOString(),
		...(o?.ended_at ? { ended: { at: o.ended_at, by: o.ended_by ?? "", note: o.ended_note ?? null } } : {}),
	};
}

/** The recorded-waivers list's sort key: when the override was recorded, truncated to the ms. */
const waiverSortKey = keysetSortKey(jobs.created_at);

/**
 * The recorded-waivers list, on the console paging contract (lib/query/README.md → "Paging"; #7488):
 * every waiver of the org the reader may see — in force or expired — newest first, the job id
 * breaking ties, `page.limit` rows strictly after `page.cursor`. One rows pass, reading one row more
 * than the page so the end is known exactly. No cap: waiver 101 is one "Load more" away, never cut.
 *
 * No facet pass, because the list has no filter bar (its `facets` is `null` on every page).
 * `universeEmpty` on page one is the page's own answer: with no filter, an empty first page IS an
 * empty scope, so no second read is needed to tell the two empty states apart.
 */
export async function queryEvidenceWaiversPage(
	orgId: string,
	projectIds: readonly string[],
	page: KeysetPageRequest,
): Promise<EvidenceWaiversPage> {
	const fetched = await getServiceDb()
		.select(waiverColumns)
		.from(jobs)
		.leftJoin(projects, eq(jobs.project_id, projects.id))
		.leftJoin(projectEnvironments, eq(jobs.environment_id, projectEnvironments.id))
		.leftJoin(waiverOwner, waiverOwnerJoin)
		.where(and(waiverScope(orgId, projectIds), keysetAfter(waiverSortKey, jobs.id, page.cursor)))
		.orderBy(...keysetOrderBy(waiverSortKey, jobs.id))
		.limit(keysetFetchLimit(page.limit));
	const rows: EvidenceWaiverRow[] = fetched.map((w) => ({ ...toWaiver(w), id: w.jobId }));
	const cut = keysetPage(rows, page.limit, (w) => ({ at: w.createdAt, id: w.id }));
	const first = page.cursor === undefined ? { facets: null, universeEmpty: cut.rows.length === 0 } : null;
	return keysetListPage(cut, first);
}

/**
 * Assembles the evidence roll-up of `orgId` (verify verdicts + drift posture + waivers), limited
 * to the projects in `projectIds` — the ones the reader may view (see the header).
 */
export async function queryOrgEvidence(
	orgId: string,
	projectIds: readonly string[],
	asOf: Date | null = null,
): Promise<OrgEvidence> {
	const db = getServiceDb();
	// "As of" (SPEC §2.6): only what had happened by `asOf` — jobs created by then, the drift check and
	// the scan that were latest then, the exceptions in force then. Null reads now.
	const atIso = asOf?.toISOString() ?? null;
	const byThen = atIso ? sql`${jobs.created_at} <= ${atIso}::timestamptz` : undefined;
	// The visible projects, AS PROJECTS OF THIS ORG: every pass below joins through this pair.
	const visibleProject = visibleProjectOf(orgId, projectIds);
	// The environments of those projects — the only environments a verify row may come from.
	const visibleEnvironments = db
		.select({ id: projectEnvironments.id })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(visibleProject);

	const approver = alias(user, "evidence_approver");
	const deployer = alias(user, "evidence_deployer");
	const requester = alias(user, "evidence_requester");
	const planner = alias(user, "evidence_planner");
	const planJob = alias(jobs, "evidence_plan_job");
	const verifier = alias(user, "evidence_verify_by");
	const [envs, verifyRows, currentDriftRows, securityRows, waiverRows, scannerRows, appliedRows, driftJobRows] =
		await Promise.all([
		// Every environment across the org's projects (+ the connected identity's
		// provider for the row logo, and the effective region).
		db
			.select({
				environmentId: projectEnvironments.id,
				environmentName: projectEnvironments.name,
				stage: projectEnvironments.stage,
				envRegion: projectEnvironments.region,
				projectId: projects.id,
				projectName: projects.project_name,
				projectSlug: projects.slug,
				projectRegion: projects.region,
				provider: cloudIdentities.provider,
				// Torn down by a DESTROY with no DEPLOY since, or marked destroyed (`tornDownSql`).
				tornDown: tornDownSql(ENV_ID_COLUMN),
				envStatus: projectEnvironments.status,
			})
			.from(projectEnvironments)
			.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
			.leftJoin(
				cloudIdentities,
				eq(projects.cloud_identity_id, cloudIdentities.id),
			)
			.where(visibleProject),
		// Latest verify-bearing PLAN/DEPLOY job per environment (DISTINCT ON keeps the
		// most recent row per environment_id, newest first).
		db
			.selectDistinctOn([jobs.environment_id], {
				environmentId: jobs.environment_id,
				jobId: jobs.id,
				jobType: jobs.job_type,
				meta: jobs.execution_metadata,
				createdAt: jobs.created_at,
				planSha: jobs.plan_sha256,
				startedBy: verifier.name,
				planCounts: planCountsSqlOf(jobs),
			})
			.from(jobs)
			.leftJoin(verifier, eq(jobs.user_id, verifier.id))
			.where(
				and(
					eq(jobs.org_id, orgId),
					inArray(jobs.job_type, ["PLAN", "DEPLOY"]),
					inArray(jobs.environment_id, visibleEnvironments),
					sql`${jobs.execution_metadata} -> 'verify_result' is not null`,
					byThen,
				),
			)
			.orderBy(jobs.environment_id, desc(jobs.created_at)),
		// Current drift posture per environment (one row per env, upserted each scan).
		db
			.select({
				environmentId: environmentDrift.environment_id,
				inSync: environmentDrift.in_sync,
				drifted: environmentDrift.drifted,
				details: environmentDrift.details,
				scannedAt: environmentDrift.scanned_at,
			})
			.from(environmentDrift)
			.innerJoin(projects, eq(environmentDrift.project_id, projects.id))
			.where(visibleProject),
		// Current security posture per environment (latest Trivy scan; L9).
		db
			.select({
				environmentId: environmentSecurity.environment_id,
				critical: environmentSecurity.critical,
				high: environmentSecurity.high,
				medium: environmentSecurity.medium,
				low: environmentSecurity.low,
				reportCount: environmentSecurity.report_count,
				scanned: environmentSecurity.scanned,
				scannedAt: environmentSecurity.scanned_at,
			})
			.from(environmentSecurity)
			.innerJoin(projects, eq(environmentSecurity.project_id, projects.id))
			.where(visibleProject),
		// The waivers in force now, newest first — every one (see OrgEvidence.waivers).
		db
			.select(waiverColumns)
			.from(jobs)
			.leftJoin(projects, eq(jobs.project_id, projects.id))
			.leftJoin(
				projectEnvironments,
				eq(jobs.environment_id, projectEnvironments.id),
			)
			.leftJoin(waiverOwner, waiverOwnerJoin)
			.where(and(waiverScope(orgId, projectIds), asOf ? waiverInForceAt(asOf) : waiverInForce))
			.orderBy(desc(jobs.created_at), desc(jobs.id)),
		// The environments that have the security scanner installed.
		db
			.select({ environmentId: projectAddons.environment_id })
			.from(projectAddons)
			.innerJoin(projects, eq(projectAddons.project_id, projects.id))
			.where(and(visibleProject, eq(projectAddons.addon_id, SECURITY_SCANNER_ADDON))),
		// The apply in force per environment (S1): its latest SUCCESSFUL deploy that sealed a receipt,
		// with the approval that admitted it, if one did (S5), and the names of who deployed and approved.
		db
			.selectDistinctOn([jobs.environment_id], {
				environmentId: jobs.environment_id,
				jobId: jobs.id,
				meta: jobs.execution_metadata,
				createdAt: jobs.created_at,
				completedAt: jobs.completed_at,
				deployerName: deployer.name,
				approvalId: applyApprovals.id,
				approverName: approver.name,
				decidedAt: applyApprovals.decided_at,
				requesterName: requester.name,
				credential: applyApprovals.requester_credential,
				clientName: oauthClient.name,
				tokenName: cliServiceTokens.name,
				planJobId: planJob.id,
				plannerName: planner.name,
				planAt: planJob.created_at,
				planCounts: planCountsSqlOf(planJob),
				runnerOperator: runners.operator,
			})
			.from(jobs)
			.leftJoin(runners, eq(jobs.runner_id, runners.id))
			.leftJoin(deployer, eq(jobs.user_id, deployer.id))
			.leftJoin(applyApprovals, and(eq(jobs.approval_id, applyApprovals.id), eq(applyApprovals.org_id, orgId)))
			.leftJoin(approver, eq(applyApprovals.approver_user_id, approver.id))
			.leftJoin(requester, eq(applyApprovals.requester_user_id, requester.id))
			.leftJoin(
				oauthClient,
				and(eq(applyApprovals.requester_credential, "agent_oauth"), eq(oauthClient.clientId, applyApprovals.requester_credential_ref)),
			)
			.leftJoin(
				cliServiceTokens,
				and(
					eq(applyApprovals.requester_credential, "service_token"),
					sql`${cliServiceTokens.id}::text = ${applyApprovals.requester_credential_ref}`,
					eq(cliServiceTokens.organization_id, orgId),
				),
			)
			// The plan the deploy ran, in this org (a plan id is never read across orgs).
			.leftJoin(planJob, and(eq(jobs.plan_job_id, planJob.id), eq(planJob.org_id, orgId)))
			.leftJoin(planner, eq(planJob.user_id, planner.id))
			.where(
				and(
					eq(jobs.org_id, orgId),
					eq(jobs.job_type, "DEPLOY"),
					eq(jobs.status, "SUCCESS"),
					inArray(jobs.environment_id, visibleEnvironments),
					sql`${jobs.execution_metadata} -> 'verify_receipt' is not null`,
					sql`${jobs.execution_metadata} -> 'verify_result' is not null`,
					atIso ? sql`coalesce(${jobs.completed_at}, ${jobs.created_at}) <= ${atIso}::timestamptz` : undefined,
				),
			)
			.orderBy(jobs.environment_id, desc(jobs.created_at)),
		// As of a date, the drift check that was latest then (the posture row holds only the newest).
		atIso
			? db
					.selectDistinctOn([jobs.environment_id], {
						environmentId: jobs.environment_id,
						meta: jobs.execution_metadata,
						createdAt: jobs.created_at,
					})
					.from(jobs)
					.where(
						and(
							eq(jobs.org_id, orgId),
							eq(jobs.job_type, "DETECT_DRIFT"),
							eq(jobs.status, "SUCCESS"),
							inArray(jobs.environment_id, visibleEnvironments),
							sql`${jobs.execution_metadata} -> 'drift_posture' is not null`,
							byThen,
						),
					)
					.orderBy(jobs.environment_id, desc(jobs.created_at))
			: Promise.resolve([]),
	]);
	const scannerEnvs = new Set(scannerRows.map((r) => r.environmentId));

	// Index the latest verify + drift by environment for the row assembly.
	const verifyByEnv = new Map<string, (typeof verifyRows)[number]>();
	for (const r of verifyRows) {
		if (r.environmentId) verifyByEnv.set(r.environmentId, r);
	}
	// Now: the posture rows. As of a date: the posture row when it was taken by then (nothing newer
	// replaced it), else the drift check that was latest then.
	const driftByEnv = new Map<string, (typeof currentDriftRows)[number]>();
	for (const r of currentDriftRows) {
		if (r.environmentId && (!asOf || r.scannedAt <= asOf)) driftByEnv.set(r.environmentId, r);
	}
	for (const r of driftJobRows) {
		const p = r.meta?.drift_posture;
		if (!r.environmentId || !p || driftByEnv.has(r.environmentId)) continue;
		driftByEnv.set(r.environmentId, {
			environmentId: r.environmentId,
			inSync: p.in_sync,
			drifted: p.drifted,
			details: p.details ?? [],
			scannedAt: p.scanned_at && !Number.isNaN(Date.parse(p.scanned_at)) ? new Date(p.scanned_at) : r.createdAt,
		});
	}
	const appliedByEnv = new Map<string, EvidenceApplied>();
	for (const r of appliedRows) {
		const report = r.meta?.verify_result;
		const receipt = r.meta?.verify_receipt;
		if (!r.environmentId || !report || !receipt) continue;
		appliedByEnv.set(r.environmentId, {
			jobId: r.jobId,
			jobType: "DEPLOY",
			verdict: report.verdict,
			evaluatedAt: r.createdAt.toISOString(),
			hasReceipt: true,
			summary: report.summary ?? null,
			report,
			receipt,
			appliedAt: (r.completedAt ?? r.createdAt).toISOString(),
			appliedBy: r.deployerName ?? null,
			runnerOperator: r.runnerOperator ?? null,
			approval: r.approvalId
				? {
						approvedBy: r.approverName ?? null,
						decidedAt: r.decidedAt?.toISOString() ?? null,
						requestedBy: r.requesterName ?? null,
						via: viaOf(r.credential),
						client: r.clientName ?? r.tokenName ?? null,
					}
				: null,
			plan: r.planJobId && r.planAt
				? { jobId: r.planJobId, by: r.plannerName ?? null, at: r.planAt.toISOString(), counts: countsOf(r.planCounts) }
				: null,
		});
	}
	const securityByEnv = new Map<string, (typeof securityRows)[number]>();
	// Only the latest scan is kept, so as of a date before it there is no scan to show.
	for (const r of securityRows) {
		if (r.environmentId && (!asOf || r.scannedAt <= asOf)) securityByEnv.set(r.environmentId, r);
	}

	const rows: EvidenceEnvRow[] = envs.map((env) => {
		const v = verifyByEnv.get(env.environmentId);
		const meta = v?.meta ?? null;
		const report = meta?.verify_result ?? null;
		const verify: EvidenceVerify | null =
			v && report
				? {
						jobId: v.jobId,
						jobType: v.jobType === "DEPLOY" ? "DEPLOY" : "PLAN",
						verdict: report.verdict,
						evaluatedAt: v.createdAt.toISOString(),
						hasReceipt: Boolean(meta?.verify_receipt),
						summary: report.summary ?? null,
						report,
						receipt: meta?.verify_receipt ?? null,
						plan: { jobId: v.jobId, by: v.startedBy ?? null, at: v.createdAt.toISOString(), counts: countsOf(v.planCounts) },
						planSha: v.planSha || null,
					}
				: null;
		const destroyed = env.tornDown === true || env.envStatus === "DESTROYED";
		const d = destroyed ? undefined : driftByEnv.get(env.environmentId);
		const drift: EvidenceDrift | null = d
			? {
					inSync: d.inSync,
					drifted: d.drifted,
					details: d.details ?? [],
					scannedAt: d.scannedAt.toISOString(),
				}
			: null;
		const sec = destroyed ? undefined : securityByEnv.get(env.environmentId);
		const security: EvidenceSecurity | null = sec
			? {
					critical: sec.critical,
					high: sec.high,
					medium: sec.medium,
					low: sec.low,
					scanned: sec.scanned,
					scannedAt: sec.scannedAt.toISOString(),
					reportCount: sec.reportCount,
				}
			: null;
		return {
			projectId: env.projectId,
			projectName: env.projectName,
			projectSlug: env.projectSlug,
			environmentId: env.environmentId,
			environmentName: env.environmentName,
			stage: env.stage,
			// The connected identity's provider, else the report's detected provider.
			provider: env.provider ?? report?.provider ?? null,
			region: env.envRegion ?? env.projectRegion,
			verify,
			applied: destroyed ? null : (appliedByEnv.get(env.environmentId) ?? null),
			drift,
			security,
			securityScanner: scannerEnvs.has(env.environmentId) ? "installed" : "absent",
			destroyed,
		};
	});

	const waivers: EvidenceWaiver[] = waiverRows.map(toWaiver);

	const summary: EvidenceSummary = {
		environments: rows.length,
		verified: rows.filter((r) => r.verify?.verdict === "pass").length,
		warning: rows.filter((r) => r.verify?.verdict === "warn").length,
		failing: rows.filter((r) => r.verify?.verdict === "fail").length,
		notEvaluable: rows.filter((r) => r.verify?.verdict === "not_evaluable")
			.length,
		unverified: rows.filter((r) => !r.verify).length,
		inSync: rows.filter((r) => r.drift?.inSync === true).length,
		drifted: rows.filter((r) => r.drift && !r.drift.inSync).length,
		driftUnknown: rows.filter((r) => !r.drift).length,
		activeWaivers: waivers.length,
		criticalHighVulns: rows.reduce(
			(n, r) =>
				n + (r.security?.scanned ? r.security.critical + r.security.high : 0),
			0,
		),
		securityUnknown: rows.filter((r) => !r.security?.scanned).length,
	};

	return { rows, waivers, summary };
}
