// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A RE-SCAN'S END: did the stack change, and if it did, a re-scan pull request (spec
// git-app-pr-loop.md §4.8, GIT-G12).
//
//   the ANALYZE_REPO job ends (job-status route)
//     → it is a re-scan: its stored key is the re-scan key of one source of its org at the commit it
//       scanned (keys.ts). Anything else is not ours and nothing happens.
//     → a digest: the source records the commit as `last_scanned_sha`
//     → the project still opts in and the org is not on the Hobby plan
//     → the stack is inferred ONCE (metered at 0 credits — the scan's credits were charged when it was
//       queued, as lib/proposals/server.ts does) and its signature recorded on the job (stack.ts)
//     → compared with the previous signature of that source. The first re-scan is the baseline and
//       opens nothing; one that adds no need opens nothing
//     → the ADDED needs are materialised as a changeset (lib/proposals/materialise.ts), and of its
//       changes only the ones that ADD a component the design file has a section for are kept
//     → those rows go through the change-PR writer as kind `rescan` (lib/git/change-pr/**): rendered
//       over the stored design in a DESIGN_FILE job, committed to `alethia/rescan-<project>`, a pull
//       request the loop then plans like any change pull request. Nothing is applied here.
//     → then, if the branch moved past the commit while the scan ran, one more re-scan for its head
//       (pushes during an outstanding re-scan were not queued, push.ts).
//
// WHY ONLY ADDITIONS (the A3 gap). `materialiseChangeset` proposes a design from EMPTY: every
// component it names is a CREATE. Laid over a stored design, a CREATE of a component that exists is an
// UPDATE of it with the proposal's defaults, which would overwrite what a person tuned. Until a
// proposal can be diffed against an existing design (GIT-A3), a re-scan proposes only components that
// are new — for needs whose `<kind>:<engine>` the previous inference did not have — and never changes
// or removes one.

import type { Actor } from "@/lib/authz/types";
import { meteringFailed, recordAiUsage } from "@/lib/billing/ai-quota";
import { getOrgPlanStanding } from "@/lib/billing/queries";
import { defaultStartDeps, startChangePullRequest } from "@/lib/git/change-pr/change-pr";
import { overlayStagedChanges, type StagedRow } from "@/lib/git/change-pr/overlay";
import { loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import { installationInstaller } from "@/lib/git/pr-loop/store";
import { type DesignFileInputs, readDesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { log } from "@/lib/observability/log";
import { materialiseChangeset } from "@/lib/proposals/materialise";
import type { InferStackResult } from "@/lib/scanner/infer";
import type { ExecutionMetadata, RepoDigest, RescanOutcomeKind, RescanRecord } from "@/types/jsonb.types";
import { branchHeadFor } from "./github-head";
import { COMMIT_SHA, rescanScanKey, rescanScanStoredKey } from "./keys";
import { addedNeeds, stackSignature } from "./stack";
import {
	findSourcesByUrl,
	hasOutstandingRescan,
	previousSignature,
	type RescanProject,
	type RescanSource,
	readRescanProject,
	readSourceRepository,
	recordRescan,
	recordScannedSha,
} from "./store";

/** True when `orgId` may re-scan on push: any plan in force but Hobby (community). */
export async function planAllowsRescan(orgId: string): Promise<boolean> {
	const standing = await getOrgPlanStanding(orgId);
	return standing.inForce && standing.plan !== "community";
}

/**
 * Queues the re-scan of `source` at commit `sha` as `actor`, through `scanRepo` — the same entry the
 * assistant uses, so the scan ceilings, the AI budget and the job quota all apply. The per-commit key
 * makes a second push of one commit queue nothing. Loaded on demand: the action module carries the
 * whole scanner, which a push that re-scans nothing never needs.
 */
export async function queueRescan(actor: Actor, source: RescanSource, sha: string): Promise<void> {
	const [{ runWithActor }, { scanRepo }] = await Promise.all([
		import("@/lib/authz/actor-context"),
		import("@/app/server/actions/scanner"),
	]);
	await runWithActor(actor, () =>
		scanRepo(source.repoUrl, { ref: sha, idempotencyKey: rescanScanKey(source.projectId, source.sourceId, sha) }),
	);
}

/** The loop's actor for `source`'s installation, or null when its installer no longer acts in the org. */
async function actorForSource(source: RescanSource): Promise<Actor | null> {
	const installer = await installationInstaller(source.gitInstallationId);
	return installer ? loopActor(installer, source.orgId) : null;
}

/** Infers the stack of `digest` once. Loaded on demand: the model client is server-only and heavy. */
async function inferDigest(digest: RepoDigest): Promise<InferStackResult> {
	const { inferStack } = await import("@/lib/scanner/infer");
	return inferStack(digest);
}

/** The head of the branch `source` follows, or null when it cannot be read. */
async function readSourceHead(source: RescanSource): Promise<string | null> {
	const target = await readSourceRepository(source);
	if (!target) return null;
	const app = await loadAppCredentialsFor(target.registrationId);
	if (!app) return null;
	return branchHeadFor(app, target.repo, source.ref ?? source.defaultBranch);
}

/** Starts the re-scan pull request of `projectId` with `rows` in place of the person's staged rows. */
async function startRescanPullRequest(actor: Actor, projectId: string, rows: StagedRow[]) {
	return startChangePullRequest(actor, projectId, Date.now(), { ...defaultStartDeps, readStagedRows: async () => rows }, "rescan");
}

/** The collaborators of {@link advanceAfterRescan}, replaceable in tests. */
export interface RescanEndDeps {
	findSourcesByUrl: typeof findSourcesByUrl;
	recordScannedSha: typeof recordScannedSha;
	recordRescan: typeof recordRescan;
	planAllowsRescan: (orgId: string) => Promise<boolean>;
	readProject: (projectId: string, orgId: string) => Promise<RescanProject | null>;
	inferStack: (digest: RepoDigest) => Promise<InferStackResult>;
	meter: (orgId: string, userId: string, jobId: string, inferred: InferStackResult) => void;
	previousSignature: typeof previousSignature;
	actorFor: (source: RescanSource) => Promise<Actor | null>;
	readInputs: (actor: Actor, projectId: string) => Promise<DesignFileInputs | null>;
	startRescan: typeof startRescanPullRequest;
	readHead: (source: RescanSource) => Promise<string | null>;
	hasOutstandingRescan: (userId: string, source: RescanSource) => Promise<boolean>;
	queueRescan: typeof queueRescan;
}

const defaultEndDeps: RescanEndDeps = {
	findSourcesByUrl,
	recordScannedSha,
	recordRescan,
	planAllowsRescan,
	readProject: readRescanProject,
	inferStack: inferDigest,
	meter: (orgId, userId, jobId, inferred) => {
		void recordAiUsage({
			orgId,
			userId,
			kind: "scan",
			// The re-scan's credits were charged when it was queued; this row carries cost-of-serve only.
			credits: 0,
			source: "included",
			refId: jobId,
			model: inferred.model,
			inputTokens: inferred.inputTokens,
			outputTokens: inferred.outputTokens,
			cachedInputTokens: inferred.cachedInputTokens,
		}).catch(meteringFailed(orgId));
	},
	previousSignature,
	actorFor: actorForSource,
	readInputs: readDesignFileInputs,
	startRescan: startRescanPullRequest,
	readHead: readSourceHead,
	hasOutstandingRescan,
	queueRescan,
};

/** The fields of an ended job a re-scan's end reads. */
export interface RescanJobFields {
	id: string;
	job_type: string;
	org_id: string | null;
	user_id: string | null;
	idempotency_key: string | null;
	config_snapshot: Record<string, unknown>;
	execution_metadata: ExecutionMetadata | null;
}

/** The source and commit an ended scan job re-scanned, or null when it is not a re-scan. */
async function recognise(job: RescanJobFields, deps: RescanEndDeps): Promise<{ source: RescanSource; sha: string } | null> {
	if (job.job_type !== "ANALYZE_REPO" || !job.org_id || !job.user_id || !job.idempotency_key) return null;
	const repoUrl = job.config_snapshot.repo_url;
	const sha = job.config_snapshot.ref;
	if (typeof repoUrl !== "string" || typeof sha !== "string" || !COMMIT_SHA.test(sha)) return null;
	const orgId = job.org_id;
	const userId = job.user_id;
	const candidates = await deps.findSourcesByUrl(orgId, repoUrl);
	const source = candidates.find(
		(c) => rescanScanStoredKey(orgId, userId, c.projectId, c.sourceId, sha) === job.idempotency_key,
	);
	return source ? { source, sha } : null;
}

/** The outcome of one re-scan, as recorded on its job. */
type RescanResult = Omit<RescanRecord, "project_id" | "source_id" | "sha">;

/** A result naming only its outcome. */
function only(outcome: RescanOutcomeKind, signature?: string[]): RescanResult {
	return signature ? { outcome, signature } : { outcome };
}

/**
 * The component types a NEED materialises as — the staged types of `inferredNeedSchema`'s kinds. The
 * changeset also carries the project's base (network, cluster, DNS, registries), which a scan did not
 * find and a re-scan therefore never proposes.
 */
const NEED_COMPONENT_TYPES: ReadonlySet<string> = new Set(["database", "cache", "queue", "topic", "nosql", "secret"]);

/**
 * The rows a re-scan proposes for `added`: the changeset materialised for them, kept to the changes
 * that ADD a need's component the design file has a section for — each checked by laying it alone
 * over the stored design. Exported for the tests.
 */
export function rescanRows(
	inputs: DesignFileInputs,
	source: RescanSource,
	jobId: string,
	stack: InferStackResult["stack"],
	placement: RescanProject["placement"],
): StagedRow[] {
	const changeset = materialiseChangeset({
		proposalId: jobId,
		revision: 1,
		baseDesignRevision: null,
		inferences: [{ repo_url: source.repoUrl, scan_path: source.scanPath, stack, services: [] }],
		sources: [
			{
				repo_url: source.repoUrl,
				ref: source.ref,
				sha: null,
				scan_path: source.scanPath,
				installation_repo_id: null,
				scan_job_id: jobId,
			},
		],
		evidence: [],
		placement,
		shapeProvider: placement?.provider ?? "aws",
		prices: null,
	});
	return changeset.changes
		.map((c): StagedRow => ({ environment_id: null, component_type: c.component_type, op: c.op, payload: c.payload }))
		.filter((row) => {
			if (row.op !== "CREATE" || !NEED_COMPONENT_TYPES.has(row.component_type)) return false;
			const laid = overlayStagedChanges(inputs, [row]);
			return laid.ok && laid.counts.created === 1;
		});
}

/** The body of the end once the scan is recognised and succeeded: infer, compare, propose. */
async function propose(
	job: RescanJobFields,
	source: RescanSource,
	digest: RepoDigest,
	userId: string,
	deps: RescanEndDeps,
): Promise<RescanResult> {
	const project = await deps.readProject(source.projectId, source.orgId);
	if (!project) return only("not_found");
	if (!project.rescanOnPush) return only("disabled");
	if (!(await deps.planAllowsRescan(source.orgId))) return only("plan_refused");

	const inferred = await deps.inferStack(digest);
	deps.meter(source.orgId, userId, job.id, inferred);
	const signature = stackSignature(inferred.stack);
	const previous = await deps.previousSignature(source, job.id);
	if (previous === null) return only("baseline", signature);
	const added = addedNeeds(previous, inferred.stack);
	if (added.length === 0) return only("unchanged", signature);

	const actor = await deps.actorFor(source);
	if (!actor) return only("no_actor", signature);
	const inputs = await deps.readInputs(actor, source.projectId);
	if (!inputs) return only("not_found", signature);
	const rows = rescanRows(inputs, source, job.id, { ...inferred.stack, needs: added }, project.placement);
	if (rows.length === 0) return only("nothing_to_add", signature);

	const started = await deps.startRescan(actor, source.projectId, rows);
	if (!started.ok) return { outcome: "refused", signature, reason: started.reason };
	return { outcome: "proposed", signature, render_job_id: started.jobId };
}

/**
 * Queues one more re-scan of `source` when its branch moved past `sha` while the scan ran — once,
 * for the head, and only while the project still opts in and the org's plan allows it.
 */
async function catchUp(source: RescanSource, sha: string, deps: RescanEndDeps): Promise<void> {
	const project = await deps.readProject(source.projectId, source.orgId);
	if (!project?.rescanOnPush || !(await deps.planAllowsRescan(source.orgId))) return;
	const head = await deps.readHead(source);
	if (head === null || head === sha) return;
	const actor = await deps.actorFor(source);
	if (!actor || (await deps.hasOutstandingRescan(actor.userId, source))) return;
	await deps.queueRescan(actor, source, head);
}

/**
 * Finishes a re-scan after its ANALYZE_REPO job ended: records the commit, infers and compares the
 * stack, opens or updates the re-scan pull request when it gained a need, and catches up with the
 * branch head. A job that is not a re-scan answers null and changes nothing. Never throws.
 */
export async function advanceAfterRescan(
	job: RescanJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: RescanEndDeps = defaultEndDeps,
): Promise<RescanRecord | null> {
	try {
		const recognised = await recognise(job, deps);
		if (!recognised || !job.user_id) return null;
		const { source, sha } = recognised;
		const digest = job.execution_metadata?.repo_digest;
		let result: RescanResult;
		if (status === "SUCCESS" && digest) {
			await deps.recordScannedSha(source, sha);
			result = await propose(job, source, digest, job.user_id, deps);
		} else {
			result = only("scan_failed");
		}
		const record: RescanRecord = { project_id: source.projectId, source_id: source.sourceId, sha, ...result };
		await deps.recordRescan(job.id, record);
		await catchUp(source, sha, deps).catch((err) => log.warn("[rescan] catching up with the branch head failed", { err, jobId: job.id }));
		return record;
	} catch (err) {
		log.error("[rescan] finishing a re-scan failed", { err, jobId: job.id });
		return null;
	}
}
