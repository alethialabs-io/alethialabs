// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { z } from "zod";
import {
	type CloudIdentityOption,
	getVerifiedCloudIdentities,
} from "@/app/server/actions/aws/identities";
import { fetchRepositoriesByProvider } from "@/app/server/actions/git/repositories";
import { getProjectAsFormData } from "@/app/server/actions/projects";
import { auth } from "@/lib/auth";
import { getOwner } from "@/lib/auth/owner";
import { authorize, currentActor } from "@/lib/authz/guard";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { isCloudOffered } from "@/lib/cloud-providers/availability";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { isGitProvider } from "@/lib/connectors/git-providers";
import { orgHasLiveInstallation } from "@/lib/git/github-app/connector-state";
import { withActorScope } from "@/lib/db";
import { type GitProvider, jobs, projects } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { pickFreeSlug, RESERVED_PROJECT_CHILD_SLUGS } from "@/lib/routing";
import { query } from "@/lib/rpc/base";
import { type LegacyScanProposalResult, readLegacyScanProposal } from "@/lib/proposals/server";
import { normalizeProjectName, projectSlug } from "@/lib/utils/slugify";
import {
	deriveDuplicateName,
	PROJECT_NAME_MAX_LENGTH,
} from "@/lib/validations/project-form.schema";

// THE PROJECTS DOMAIN'S READS (ADR 0005 D1, #6131) — what the create flow (`/{org}/~/new`) and the
// cross-cloud duplicate dialog read. The bodies MOVED here, out of `"use server"` modules:
//   · readScanStatus / readScanProposal ← app/server/actions/scanner.ts getScanProposal (deleted)
//   · readDuplicateTargets              ← app/server/actions/projects.ts getProjectDuplicateSummary
//                                         (deleted) + the dialog's own getVerifiedCloudIdentities
//   · readNameAvailability              — new: the Configure screen's inline name check (F035)
//   · readLinkedGitProviders            — the caller's linked git accounts. Not `getLinkedProviders`
//                                         (app/server/actions/identities.ts, which the selector on
//                                         other screens still calls): that one answers [] on ANY
//                                         failure, and a read that turns an outage into "nothing is
//                                         linked" would render the Link panel as if it were true.
//
// The shell's project LIST is `workspace.projects` (#6114); a write that changes it invalidates that
// key, and the `projects` topic carries other people's changes.

// ── The import flow's scan (`?scan=<jobId>`) ─────────────────────────────────────────────────────

/**
 * Where a repository scan is, WITHOUT reading what it found. `SCANNED` means the runner has written
 * the repo digest; the proposal is then a separate read ({@link readScanProposal}).
 *
 * TWO READS, NOT ONE, because they cost different amounts. This one is a single indexed row read and
 * is what the `jobs` topic refreshes, so the Configure screen learns the scan finished within a
 * second of the runner writing it — with no poll. The proposal's FIRST read runs a model inference
 * (and meters it) and stores the result; later reads answer from the stored row, but each still
 * reads the digest-bearing job rows and the proposal, so it stays off every topic.
 *
 * A failed or cancelled scan stays `PENDING` with that `jobStatus`, so the screen can say the scan
 * failed rather than wait forever.
 */
export type ScanStatus =
	| { status: "NOT_FOUND" }
	| {
			status: "PENDING";
			jobStatus: string;
			repoUrl: string | null;
			ref: string | null;
			/** When the scan started (else was queued), ISO 8601: the row's elapsed time counts from it. */
			startedAt: string | null;
			/** Why a failed scan stopped, in the runner's words, cut to {@link SCAN_REASON_MAX} characters. */
			reason: string | null;
	  }
	| {
			status: "SCANNED";
			/** The repository and branch the scan is of: a row a `?scan=` link opened names it from here. */
			repoUrl: string | null;
			ref: string | null;
			/** How long the scan took, in whole seconds; null when the job did not record both ends. */
			seconds: number | null;
			/** The deployable things it found: Dockerfiles, compose files, Kubernetes manifests and services. */
			found: number;
			/** The services of a monorepo, by path, when it found two or more (at most {@link SCAN_SERVICES_MAX}). */
			services: string[];
	  };

/** The longest failure reason a row shows. */
const SCAN_REASON_MAX = 200;
/** The most service paths a row names. */
const SCAN_SERVICES_MAX = 10;

/** {@link readScanProposal}'s answer — the scan lifecycle the Configure screen renders. */
export type ScanProposalResult = LegacyScanProposalResult;

/**
 * The scan job addressed by `jobId`, as the two scan reads may see it: an ANALYZE_REPO job (a job of
 * any other kind is not a scan, and answers NOT_FOUND rather than "pending" forever), visible to the
 * caller under the jobs rule (`lib/jobs/visibility.ts` — these reads are on its list), read under
 * the caller's RLS. The proposal read applies the same three conditions in lib/proposals/repository.ts.
 */
async function scanJobWhere(jobId: string) {
	const actor = await authorize("view", { type: "job" });
	return and(eq(jobs.id, jobId), eq(jobs.job_type, "ANALYZE_REPO"), await jobVisibleTo(actor));
}

/** See {@link ScanStatus}. Another tenant's job, or one that is not a scan, is NOT_FOUND. */
export async function readScanStatus(jobId: string): Promise<ScanStatus> {
	const where = await scanJobWhere(jobId);
	const actor = await currentActor();
	const job = await withActorScope(actor, async (tx) => {
		const [j] = await tx
			.select({
				status: jobs.status,
				// Whether the digest is there, asked in SQL so the digest itself never leaves the
				// database on a read the jobs topic repeats.
				scanned: sql<boolean>`coalesce(jsonb_typeof(${jobs.execution_metadata} -> 'repo_digest') = 'object', false)`,
				// The repository the scan is of, as `queueRepoScan` wrote it: a row a `?scan=` link
				// opened knows only the job, and a failed one needs the URL to be scanned again.
				repoUrl: sql<string | null>`${jobs.config_snapshot} ->> 'repo_url'`,
				ref: sql<string | null>`${jobs.config_snapshot} ->> 'ref'`,
				startedAt: sql<string | null>`to_char(coalesce(${jobs.started_at}, ${jobs.created_at}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
				seconds: sql<number | null>`floor(extract(epoch from (${jobs.completed_at} - coalesce(${jobs.started_at}, ${jobs.created_at}))))::int`,
				reason: sql<string | null>`left(${jobs.error_message}, ${SCAN_REASON_MAX})`,
				// A count and the service paths, worked out in SQL: the digest itself never leaves the
				// database on a read the jobs topic repeats.
				found: sql<number>`(
					coalesce(jsonb_array_length(${jobs.execution_metadata} -> 'repo_digest' -> 'dockerfiles'), 0) +
					coalesce(jsonb_array_length(${jobs.execution_metadata} -> 'repo_digest' -> 'compose'), 0) +
					coalesce(jsonb_array_length(${jobs.execution_metadata} -> 'repo_digest' -> 'k8s_manifests'), 0) +
					coalesce(jsonb_array_length(${jobs.execution_metadata} -> 'repo_digest' -> 'services'), 0)
				)::int`,
				services: sql<string[] | null>`(
					select array_agg(s ->> 'path') from (
						select s from jsonb_array_elements(
							case when jsonb_typeof(${jobs.execution_metadata} -> 'repo_digest' -> 'services') = 'array'
							then ${jobs.execution_metadata} -> 'repo_digest' -> 'services' else '[]'::jsonb end
						) as s limit ${SCAN_SERVICES_MAX}
					) as listed
				)`,
			})
			.from(jobs)
			.where(where)
			.limit(1);
		return j ?? null;
	});
	if (!job) return { status: "NOT_FOUND" };
	if (job.scanned) {
		const services = (job.services ?? []).filter((path) => typeof path === "string" && path !== "");
		return {
			status: "SCANNED",
			repoUrl: job.repoUrl ?? null,
			ref: job.ref ?? null,
			seconds: job.seconds ?? null,
			found: job.found ?? 0,
			services: services.length >= 2 ? services : [],
		};
	}
	return {
		status: "PENDING",
		jobStatus: job.status,
		repoUrl: job.repoUrl ?? null,
		ref: job.ref ?? null,
		startedAt: job.startedAt ?? null,
		reason: job.reason ?? null,
	};
}

/**
 * Build a review-ready proposal from a completed scan: the model infers an InferredStack from the
 * digest, then a deterministic mapper turns it into a guaranteed-valid Project placed on the caller's
 * first verified cloud account on an offered cloud — any of the five, so a Hetzner account is
 * proposed as Hetzner. The inference is STORED (lib/proposals/server.ts): it runs once per scan for
 * every replica and every restart, and only that one inference is metered. Addressed by the same
 * rule as {@link readScanStatus} (an ANALYZE_REPO job the caller may see), or NOT_FOUND.
 */
export async function readScanProposal(jobId: string): Promise<ScanProposalResult> {
	return readLegacyScanProposal([jobId]);
}

// ── The import panel ─────────────────────────────────────────────────────────────────────────────

/**
 * The git providers the repository picker offers: those linked to the signed-in person's login
 * (Better Auth's account rows), plus GitHub whenever the org has a live Alethia GitHub App
 * installation — the org's connection lists its repositories whether or not this person linked their
 * own account (GIT-G3). No session is no accounts; any OTHER failure throws, so the panel renders an
 * error rather than the Link panel — "nothing is linked" is a claim, and an outage is not evidence
 * for it.
 */
export async function readLinkedGitProviders(): Promise<GitProvider[]> {
	if (!(await getOwner())) return [];
	const [accounts, installed] = await Promise.all([
		auth.api.listUserAccounts({ headers: await headers() }),
		currentActor().then(orgHasLiveInstallation),
	]);
	const linked = new Set<GitProvider>();
	for (const a of accounts) if (isGitProvider(a.providerId)) linked.add(a.providerId);
	if (installed) linked.add("github");
	return [...linked];
}

// ── The Configure screen's name field ────────────────────────────────────────────────────────────

/** {@link readNameAvailability}'s answer. */
export interface NameAvailability {
	/** False when the org already holds this name — compared without regard to case, as the index does. */
	available: boolean;
	/** The URL slug a project of this name would get NOW: de-duplicated, as the create will do. */
	slug: string;
}

/**
 * Whether the org can take `name` for a new project, asked while the user types (F035).
 *
 * The SAME two answers `insertProjectWithDefaultFabric` (lib/queries/projects.ts) gives at create
 * time, from the same predicates: the NAME collides case-insensitively (the
 * `projects_org_id_project_name_key` index), and the SLUG is de-duplicated with `pickFreeSlug` over
 * the org's slugs plus the reserved project-child segments. So the screen can show the URL the
 * project will really get — `acme/api-2`, not `acme/api` — before it is created.
 *
 * It is a preview, not a reservation: the index still decides a race at create time, and the create's
 * refusal is still rendered beside the field. It reveals nothing the create would not: a create of
 * the same name answers "already exists" too, and only to the same caller in the same org.
 */
export async function readNameAvailability(name: string): Promise<NameAvailability> {
	const actor = await authorize("view", { type: "project" });
	const wanted = normalizeProjectName(name);
	const existing = await withActorScope(actor, async (tx) => {
		const rows = await tx
			.select({ slug: projects.slug, project_name: projects.project_name })
			.from(projects)
			.where(eq(projects.org_id, actor.orgId));
		return rows;
	});
	const lower = wanted.toLowerCase();
	const taken = existing.some((r) => r.project_name.toLowerCase() === lower);
	const slug = pickFreeSlug(projectSlug(wanted), [
		...existing.map((r) => r.slug),
		...RESERVED_PROJECT_CHILD_SLUGS,
	]);
	return { available: !taken, slug };
}

// ── The cross-cloud duplicate dialog ─────────────────────────────────────────────────────────────

/**
 * The infrastructure categories a project's default environment currently provisions — used by the
 * cross-cloud duplicate dialog to preview which managed services will be translated (cluster → GKE,
 * Aurora → Cloud SQL, …). `network` + `cluster` are always present; the rest are listed only when
 * the design actually has one. Purely a read of the design (no provisioned state).
 */
export type DuplicateCategory =
	| "network"
	| "cluster"
	| "dns"
	| "databases"
	| "caches"
	| "nosql"
	| "queues"
	| "topics"
	| "secrets";

/**
 * True when a clone can be created on `provider`: a cloud with provisioning templates and a
 * conversion mapping (every provisioning slug has both) that this deployment also offers. Asked per
 * read, because the offered set can differ between deployments.
 */
function isDuplicateTarget(provider: string): boolean {
	return isCloudProviderSlug(provider) && isCloudOffered(provider);
}

/** {@link readDuplicateTargets}'s answer: everything the duplicate dialog shows before submit. */
export interface DuplicateTargets {
	provider: CloudProviderSlug;
	projectName: string;
	categories: DuplicateCategory[];
	suggestedNames: Record<CloudProviderSlug, string>;
	/** The caller's verified cloud accounts a clone can go to: another cloud, and one we convert to. */
	identities: CloudIdentityOption[];
}

/**
 * Source provider, the service categories present, the per-target default NAME and the target
 * accounts, for the cross-cloud duplicate preview — ONE read, so the dialog opens on one round trip.
 *
 * `suggestedNames` is what pre-fills the dialog's name field, and it is keyed by target cloud
 * because the suffix NAMES that cloud — a field still reading " (aws)" after the user switched the
 * target to GCP is a wrong default, not a stale one. It is computed HERE, by the same
 * `deriveDuplicateName` the action falls back to, rather than in the client: a second derivation in
 * the dialog would be a second source of truth, and the client has no business reading the org's
 * project names to de-duplicate against. Only the source project's own name reaches the client, in
 * five pre-composed strings.
 *
 * It is a SUGGESTION and nothing here checks it against `PROJECT_NAME_MAX_LENGTH`: when the source
 * name is long enough the suggestion is over the cap and the form says so on the first render —
 * which is the honest reading, because that is precisely the project #4738 made un-duplicatable and
 * the field the user must now shorten.
 */
export async function readDuplicateTargets(projectId: string): Promise<DuplicateTargets> {
	const { formData, provider } = await getProjectAsFormData(projectId);
	const categories: DuplicateCategory[] = ["network", "cluster"];
	if (formData.dns?.enabled) categories.push("dns");
	if (formData.databases?.length) categories.push("databases");
	if (formData.caches?.length) categories.push("caches");
	if (formData.nosql_tables?.length) categories.push("nosql");
	if (formData.queues?.length) categories.push("queues");
	if (formData.topics?.length) categories.push("topics");
	if (formData.secrets?.length) categories.push("secrets");

	const actor = await currentActor();
	const takenNames = await withActorScope(actor, async (tx) => {
		const names = await tx
			.select({ project_name: projects.project_name })
			.from(projects)
			.where(eq(projects.org_id, actor.orgId));
		return names.map((n) => n.project_name);
	});
	const sourceName = formData.project.project_name;
	// A literal annotated `Record<CloudProviderSlug, string>` rather than a fold over
	// `CLOUD_PROVIDER_SLUGS`: the annotation is checked in BOTH directions, so a cloud added to the
	// slug union fails to compile here until it is given a suggestion, and one removed fails too.
	const suggestedNames: Record<CloudProviderSlug, string> = {
		aws: deriveDuplicateName(sourceName, "aws", takenNames),
		gcp: deriveDuplicateName(sourceName, "gcp", takenNames),
		azure: deriveDuplicateName(sourceName, "azure", takenNames),
		hetzner: deriveDuplicateName(sourceName, "hetzner", takenNames),
		alibaba: deriveDuplicateName(sourceName, "alibaba", takenNames),
	};

	// Only other-provider accounts on a cloud we can provision, convert to, and offer.
	const identities = (await getVerifiedCloudIdentities()).filter(
		(i) => i.provider !== provider && isDuplicateTarget(i.provider),
	);

	return { provider, projectName: sourceName, categories, suggestedNames, identities };
}

const byScanJob = z.object({ jobId: z.string().uuid() });
const byProject = z.object({ projectId: z.string().uuid() });
const byName = z.object({ name: z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH) });
const byGitProvider = z.object({ provider: z.enum(["github", "gitlab", "bitbucket"]) });

/**
 * The projects domain's read procedures (ADR 0005 D1). Pre-created and wired into the root router
 * by #6113 so no lane ever edits `router.ts` (stress test R10). Each starts from `query` in
 * `@/lib/rpc/base`.
 */
export const projectsRouter = {
	/** The git providers the CALLER has linked — the import panel's first paint (F034). */
	linkedGitProviders: query.handler(() => readLinkedGitProviders()),
	scanStatus: query.input(byScanJob).handler(({ input }) => readScanStatus(input.jobId)),
	scanProposal: query.input(byScanJob).handler(({ input }) => readScanProposal(input.jobId)),
	nameAvailability: query.input(byName).handler(({ input }) => readNameAvailability(input.name)),
	/**
	 * The repositories the create page lists inline (CP-24): GitHub's from the org's app
	 * installations, GitLab's and Bitbucket's through the caller's own link. A GET read, so the list
	 * never queues behind the page's writes as a server action would.
	 */
	repositories: query.input(byGitProvider).handler(({ input }) => fetchRepositoriesByProvider(input.provider)),
	duplicateTargets: query
		.input(byProject)
		.handler(({ input }) => readDuplicateTargets(input.projectId)),
};
