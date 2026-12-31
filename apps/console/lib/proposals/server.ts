// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The proposal server (GIT-A1, spec git-app-pr-loop.md §4.1): stores what a repository scan
// suggests, so that reading it again never calls a model, and implements the read, place and decide
// calls of the contract (lib/proposals/contract.ts).
//
// ONE INFERENCE PER SCAN SET, ACROSS EVERY REPLICA. The first read of a finished set of scans takes
// an advisory lock on (org, person, the sorted job ids), infers each repository once, checks the
// model's evidence against the digest, and writes the result to `design_proposals`. Every later read
// — on this process, after a restart, on another replica — finds that row and answers from it. The
// per-process `Map` this replaces (#6131) answered only on the process that filled it. The lock is
// held across the model calls on purpose: a second reader waits for the first answer instead of
// paying for its own.
//
// A decision is recorded on the proposal row (decision R-1): the canvas overlay (GIT-A3) applies an
// accepted change to its draft. Nothing here writes a component table.

import "server-only";
import { randomUUID } from "node:crypto";
import { getVerifiedCloudIdentities } from "@/app/server/actions/aws/identities";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { authorize, authorizeRead, currentActor } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { meteringFailed, recordAiUsage } from "@/lib/billing/ai-quota";
import { DEFAULT_REGION } from "@/lib/cloud-providers";
import { isCloudOffered, offeredClouds } from "@/lib/cloud-providers/availability";
import { assertDesignIdentitiesUsable, CloudIdentityRefusedError } from "@/lib/cloud-providers/design-identities";
import { type Tx, withActorScope } from "@/lib/db";
import { pgErrorCode } from "@/lib/db/pg-error";
import type { DesignProposal } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { getRegionPrices } from "@/lib/pricing/region-prices";
import { digestFiles, locateSignal, verifyEvidence } from "@/lib/scanner/evidence";
import { type ProviderComparison, compareProviders } from "@/lib/scanner/compare";
import { inferStack } from "@/lib/scanner/infer";
import { mayUseOthersScans } from "./scan-access";
import type { ScanProposal } from "@/lib/scanner/schema";
import type { DescribedInference } from "@/lib/scanner/describe";
import { mergeScansToFormData } from "@/lib/scanner/to-project";
import { DESCRIBED_ATTACH_WINDOW_HOURS, DESCRIBED_CHECK_WINDOW_HOURS } from "./describe-sweep";
import { designSaveSchema } from "@/lib/validations/project-form.schema";
import type { DesignProposalInference, DesignProposalSource } from "@/types/jsonb.types";
import {
	type AttachDescribedProposalInput,
	type AttachDescribedProposalResult,
	type CheckDescribedProposalInput,
	type CheckDescribedProposalResult,
	checkDescribedProposalSchema,
	attachDescribedProposalSchema,
	type AttachScanProposalInput,
	type AttachScanProposalResult,
	attachScanProposalSchema,
	type ProjectLanding,
	type DecideProposalChangeInput,
	type DecideProposalChangesInput,
	decideProposalChangeSchema,
	decideProposalChangesSchema,
	isPlacementProvider,
	type PlaceProposalInput,
	type PriceProposalInput,
	type ProposalChange,
	type ProposalPriceResult,
	placeProposalSchema,
	priceProposalSchema,
	type ProposalChangeResult,
	type ProposalChangeset,
	type ProposalDecider,
	type ProposalEvidence,
	type ProposalPlacement,
	type ProposalView,
	type SetProposalAsideInput,
	type SetProposalAsideResult,
	setProposalAsideSchema,
} from "./contract";
import { dockerfilePath, materialiseChangeset } from "./materialise";
import { editedPayloadProblem } from "./payload";
import {
	attachProposalToProject,
	deleteUnattachedDescribed,
	findOpenProjectProposal,
	findProjectProposals,
	findProposal,
	findScanProposal,
	insertProposal,
	loadProjectLanding,
	loadProjectPlacement,
	loadScanJobs,
	loadScansStartedByOthers,
	loadStagedRows,
	lockProposalKey,
	memberNames,
	type ScanJobRow,
	stageProposedChange,
	stagingEnvironment,
	unstageComponent,
	updateProposal,
} from "./repository";
import {
	type ProposalStagedResult,
	type ProposalStaging,
	type StagedProposalDecision,
	stagedComponentOf,
	stagedDecisions,
	stagedDesignOf,
	stagingPlan,
} from "./stage";

/** The sentence a proposal carries when one of its scans ended without a digest. */
const SCAN_FAILED =
	"A repository scan did not finish, so there is nothing to propose from it. Retry the scan, or continue without it.";

/** A job status after which no digest will be written. */
export function isTerminalWithoutDigest(status: string): boolean {
	return status === "FAILED" || status === "CANCELLED";
}

/** The reader's view of a stored proposal. */
function viewOf(row: DesignProposal, pendingScans = 0): ProposalView {
	if (row.status === "failed") {
		return { state: "failed", proposal_id: row.id, origin: row.origin, failure: row.failure ?? SCAN_FAILED };
	}
	if ((row.status === "ready" || row.status === "closed") && row.changeset) {
		return { state: "ready", proposal_id: row.id, origin: row.origin, changeset: row.changeset };
	}
	return { state: "scanning", proposal_id: row.id, origin: row.origin, pending_scans: pendingScans };
}

/**
 * The placement a proposal starts with: the reader's first verified cloud account on a cloud this
 * deployment offers and a proposal can be placed on, in its cloud's default region. Any of the five
 * clouds — a Hetzner account yields a Hetzner changeset — and null when there is none.
 */
async function defaultPlacement(): Promise<ProposalPlacement | null> {
	for (const identity of await getVerifiedCloudIdentities()) {
		if (isCloudOffered(identity.provider) && isPlacementProvider(identity.provider)) {
			return { identity_id: identity.id, provider: identity.provider, region: DEFAULT_REGION[identity.provider] };
		}
	}
	return null;
}

/** The live price table for a placement: AWS's, when it can be read; otherwise null (fallback rates). */
async function pricesFor(placement: ProposalPlacement | null) {
	if (placement?.provider !== "aws") return null;
	// AWS publishes a region's EC2 offer as one file of several hundred MB, so a cold read can take
	// minutes. Past PRICES_WAIT_MS the proposal is priced on the built-in rates (basis "fallback")
	// instead of leaving the page waiting; the one shared read per region (getRegionPrices) carries
	// on and fills the cache for the next ask. A changeset priced at the cut-off is STORED with the
	// "fallback" basis and keeps it — it is never shown as live — until it is placed or priced again.
	const live = getRegionPrices(placement.region).catch(() => null);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waited = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), PRICES_WAIT_MS);
	});
	try {
		return await Promise.race([live, waited]);
	} finally {
		clearTimeout(timer);
	}
}

/** How long a price read waits for live AWS prices before it uses the built-in rates. */
const PRICES_WAIT_MS = 8_000;

/** The cloud an unplaced changeset's payloads are shaped for: the first one offered that can be placed on. */
function shapeProvider() {
	return offeredClouds().find(isPlacementProvider) ?? "aws";
}

/**
 * The evidence the server can stand behind for one scanned repository: each need's claims checked
 * against the digest, and each promoted service's Dockerfile with the line of its `FROM`.
 */
function evidenceFor(repoUrl: string, inference: DesignProposalInference, files: ReadonlyMap<string, string>): ProposalEvidence[] {
	const out = inference.stack.needs.flatMap((need) => verifyEvidence(repoUrl, files, need.evidence ?? []));
	for (const service of inference.services) {
		if (!service.hasDockerfile) continue;
		const path = dockerfilePath(service.path);
		const content = files.get(path);
		const from = content?.split("\n").find((l) => /^\s*FROM\s/i.test(l))?.trim();
		if (content === undefined || from === undefined) continue;
		const line = locateSignal(content, from);
		if (line !== null) out.push({ repo_url: repoUrl, path, line, signal: from, verified: true });
	}
	return out;
}

/** Whether `actor` may read a stored proposal: its author while unattached, a project viewer once attached. */
async function mayRead(row: DesignProposal, userId: string): Promise<boolean> {
	if (row.project_id === null) return row.created_by === userId;
	try {
		await authorizeRead("view", { type: "project", id: row.project_id });
		return true;
	} catch (e) {
		if (e instanceof ForbiddenError) return false;
		throw e;
	}
}

/**
 * Whether `userId` may WRITE a stored proposal (decide, place, set aside): its author while
 * unattached; once attached, a person who may see the project and also edit it. A person who may see
 * the project but not edit it is refused with a `ForbiddenError` (the denial is recorded), not told
 * the proposal does not exist — they can see it on the board. False means "as if it did not exist".
 *
 * Deciding stages nothing (decision R-1), but an accepted change is one the board then saves, so the
 * bar is the board's own write permission, `edit` on the project.
 */
async function mayWrite(row: DesignProposal, userId: string): Promise<boolean> {
	if (!(await mayRead(row, userId))) return false;
	if (row.project_id !== null) await authorizeRead("edit", { type: "project", id: row.project_id });
	return true;
}

/** A scan proposal as stored, with the scan jobs it was read against (in sorted id order). */
interface ScanProposalState {
	row: DesignProposal;
	jobs: ScanJobRow[];
}

/**
 * The proposal for a set of repository scans, made on the first read and stored. Null when any job
 * is not an ANALYZE_REPO job the reader may see, or is one someone else started of a repository the
 * organization's GitHub App does not read (lib/proposals/scan-access.ts). Until every scan has written its digest the
 * proposal is `scanning`; a scan that ended without one makes it `failed`. Once all are in, each
 * repository is inferred ONCE (and metered), the evidence is checked, and the changeset is
 * materialised for the reader's first usable cloud account — all of them merged into one changeset.
 */
async function scanProposalState(jobIds: readonly string[]): Promise<ScanProposalState | null> {
	const ids = [...new Set(jobIds)].sort();
	if (ids.length === 0) return null;
	const actor = await authorize("view", { type: "job" });
	const visible = await jobVisibleTo(actor);

	return withActorScope(actor, async (tx): Promise<ScanProposalState | null> => {
		await lockProposalKey(tx, `proposal:${actor.orgId}:${actor.userId}:${ids.join(",")}`);
		const scanJobs = await loadScanJobs(tx, ids, visible);
		if (scanJobs.length !== ids.length) return null;
		// A visible scan is not enough: one someone else started is usable only through the org's
		// GitHub App (lib/proposals/scan-access.ts). The same answer as a scan that is not there.
		if (!(await mayUseOthersScans(actor, await loadScansStartedByOthers(tx, ids, actor.userId)))) return null;
		const ordered = ids.flatMap((id) => scanJobs.filter((j) => j.id === id));

		const sources: DesignProposalSource[] = ordered.map((j) => ({
			repo_url: typeof j.config_snapshot?.repo_url === "string" ? j.config_snapshot.repo_url : "",
			ref: typeof j.config_snapshot?.ref === "string" ? j.config_snapshot.ref : null,
			sha: null,
			scan_path: "",
			installation_repo_id: null,
			scan_job_id: j.id,
		}));
		const row =
			(await findScanProposal(tx, actor, ids)) ??
			(await insertProposal(tx, {
				org_id: actor.orgId,
				origin: "scan",
				status: "scanning",
				scan_job_ids: ids,
				sources,
				created_by: actor.userId,
			}));
		if (row.status !== "scanning") return { row, jobs: ordered };
		// The row's own lock too: once attached, a reader of its project moves it on under that key
		// alone (`readProjectProposal`), so both writers must hold it to never infer twice.
		await lockProposalKey(tx, `proposal-row:${row.id}`);
		const current = (await findProposal(tx, row.id)) ?? row;
		if (current.status !== "scanning") return { row: current, jobs: ordered };
		return { row: await advanceScanProposal(tx, actor, current, ordered, defaultPlacement), jobs: ordered };
	});
}

/**
 * Moves a `scanning` proposal on, as far as its scans allow: `failed` when one ended without a
 * digest, still `scanning` while one is running, and once every digest is in, each repository is
 * inferred ONCE (and metered), the evidence is checked, and the changeset is materialised for
 * `placementFor()` — all of them merged into one changeset. The caller holds the lock its writers
 * share.
 */
async function advanceScanProposal(
	tx: Tx,
	actor: Pick<Actor, "orgId" | "userId">,
	row: DesignProposal,
	ordered: readonly ScanJobRow[],
	placementFor: () => Promise<ProposalPlacement | null>,
): Promise<DesignProposal> {
	const sources: DesignProposalSource[] = ordered.map((j) => ({
		repo_url: typeof j.config_snapshot?.repo_url === "string" ? j.config_snapshot.repo_url : "",
		ref: typeof j.config_snapshot?.ref === "string" ? j.config_snapshot.ref : null,
		sha: null,
		scan_path: "",
		installation_repo_id: null,
		scan_job_id: j.id,
	}));
	const pending = ordered.filter((j) => !j.execution_metadata?.repo_digest);
	if (pending.some((j) => isTerminalWithoutDigest(j.status))) {
		return updateProposal(tx, row.id, { status: "failed", failure: SCAN_FAILED });
	}
	if (pending.length > 0) return row;

	const inferences: DesignProposalInference[] = [];
	const evidence: ProposalEvidence[] = [];
	const usage: { model: string | null; input: number; output: number; cached: number } = {
		model: null,
		input: 0,
		output: 0,
		cached: 0,
	};
	for (const [i, job] of ordered.entries()) {
		const digest = job.execution_metadata?.repo_digest;
		if (!digest) continue;
		const repoUrl = sources[i]?.repo_url ?? digest.repo_url;
		const inferred = await inferStack(digest);
		void recordAiUsage({
			orgId: actor.orgId,
			userId: actor.userId,
			kind: "scan",
			// The scan's credits were charged when it was queued; this row carries cost-of-serve only.
			credits: 0,
			source: "included",
			refId: job.id,
			model: inferred.model,
			inputTokens: inferred.inputTokens,
			outputTokens: inferred.outputTokens,
			cachedInputTokens: inferred.cachedInputTokens,
		}).catch(meteringFailed(actor.orgId));
		usage.model = inferred.model;
		usage.input += inferred.inputTokens ?? 0;
		usage.output += inferred.outputTokens ?? 0;
		usage.cached += inferred.cachedInputTokens ?? 0;
		const inference: DesignProposalInference = {
			repo_url: repoUrl,
			scan_path: "",
			stack: inferred.stack,
			services: digest.services ?? [],
		};
		inferences.push(inference);
		evidence.push(...evidenceFor(repoUrl, inference, digestFiles(digest)));
	}

	const placement = await placementFor();
	const changeset = materialiseChangeset({
		proposalId: row.id,
		revision: row.revision + 1,
		baseDesignRevision: null,
		inferences,
		sources,
		evidence,
		placement,
		shapeProvider: shapeProvider(),
		prices: await pricesFor(placement),
	});
	return updateProposal(tx, row.id, {
		status: "ready",
		sources,
		inferred_stacks: inferences,
		evidence,
		changeset,
		revision: changeset.revision,
		model: usage.model,
		input_tokens: usage.input,
		output_tokens: usage.output,
		cached_input_tokens: usage.cached,
	});
}

/** The scans of a state that have not written a digest yet. */
function pendingJobs(state: ScanProposalState): ScanJobRow[] {
	return state.jobs.filter((j) => !j.execution_metadata?.repo_digest);
}

/** {@link scanProposalState} as the contract's {@link ProposalView}, or null when a scan is not the reader's. */
export async function proposeFromScans(jobIds: readonly string[]): Promise<ProposalView | null> {
	const state = await scanProposalState(jobIds);
	return state ? viewOf(state.row, pendingJobs(state).length) : null;
}

/**
 * The create flow's scan answer as it stood before proposals were stored (#6131), read from the
 * stored proposal: the states the Configure screen renders today. The project form is rebuilt from
 * the stored inferences for the reader's current first usable cloud account, so connecting an
 * account after the scan is seen on the next read, and no read calls a model twice.
 */
export type LegacyScanProposalResult =
	| { status: "NOT_FOUND" }
	| { status: "PENDING"; jobStatus: string }
	| { status: "NEEDS_SETUP"; needsIdentity: boolean }
	| { status: "READY"; proposal: ScanProposal };

/** See {@link LegacyScanProposalResult}. One job is the single-repository read; several are merged. */
export async function readLegacyScanProposal(jobIds: readonly string[]): Promise<LegacyScanProposalResult> {
	const state = await scanProposalState(jobIds);
	if (!state) return { status: "NOT_FOUND" };
	const waiting = pendingJobs(state)[0];
	if (waiting) return { status: "PENDING", jobStatus: waiting.status };
	const [first] = state.row.inferred_stacks;
	if (state.row.status !== "ready" || !first) return { status: "PENDING", jobStatus: state.jobs[0]?.status ?? "QUEUED" };
	const placement = await defaultPlacement();
	if (!placement) return { status: "NEEDS_SETUP", needsIdentity: true };
	const proposedProject = mergeScansToFormData(
		state.row.inferred_stacks.map((inf) => ({
			stack: inf.stack,
			repoUrl: inf.repo_url,
			ref: state.row.sources.find((s) => s.repo_url === inf.repo_url)?.ref ?? undefined,
			services: inf.services,
		})),
		{ identityId: placement.identity_id, provider: placement.provider },
	);
	return {
		status: "READY",
		// The first repository's stack heads the display; the merged project carries them all.
		proposal: { stack: first.stack, proposedProject, provider: placement.provider, identityId: placement.identity_id },
	};
}

/** Where a comparison of scans stands: no such scan, still waiting for one, or the figures. */
export type ScanComparisonResult =
	| { status: "NOT_FOUND" }
	| { status: "PENDING"; jobStatus: string }
	| { status: "READY"; comparison: ProviderComparison };

/**
 * What the scanned repositories would cost on each offered cloud, from list prices. It needs no cloud
 * account: nothing is placed, and the figures are public. The scans are read by the same rule as
 * {@link readLegacyScanProposal}, and their stored inferences are priced together, so the create
 * screen and `compare_providers` answer the same figures for the same scans.
 */
export async function compareScanCosts(jobIds: readonly string[]): Promise<ScanComparisonResult> {
	const state = await scanProposalState(jobIds);
	if (!state) return { status: "NOT_FOUND" };
	const waiting = pendingJobs(state)[0];
	if (waiting) return { status: "PENDING", jobStatus: waiting.status };
	if (state.row.status !== "ready" || state.row.inferred_stacks.length === 0) {
		return { status: "PENDING", jobStatus: state.jobs[0]?.status ?? "QUEUED" };
	}
	const needs = state.row.inferred_stacks.flatMap((inference) => inference.stack.needs);
	return { status: "READY", comparison: await compareProviders({ needs }) };
}

/** Reads one proposal by id (contract `ReadProposal`). Never scans and never calls a model. */
export async function readProposal(proposalId: string): Promise<ProposalView | null> {
	const actor = await currentActor();
	const row = await withActorScope(actor, (tx) => findProposal(tx, proposalId));
	if (!row || !(await mayRead(row, actor.userId))) return null;
	return viewOf(row);
}

/**
 * Reads the proposal open on a project (contract `ReadProjectProposal`). A scan proposal attached
 * while its scans ran (the create flow, GIT-A2) is moved on here: the first read after the last scan
 * finishes infers it — once, under the row's lock, so a second reader finds the stored answer — and
 * places it where the project says it runs. A scan this reader may not see leaves it `scanning` for
 * them; its author's read finishes it.
 */
export async function readProjectProposal(projectId: string): Promise<ProposalView | null> {
	const actor = await currentActor();
	const row = await withActorScope(actor, (tx) => findOpenProjectProposal(tx, projectId));
	if (!row || !(await mayRead(row, actor.userId))) return null;
	if (row.status !== "scanning" || row.origin !== "scan") return viewOf(row);
	const visible = await jobVisibleTo(actor);
	return withActorScope(actor, async (tx) => {
		await lockProposalKey(tx, `proposal-row:${row.id}`);
		const current = (await findProposal(tx, row.id)) ?? row;
		if (current.status !== "scanning") return viewOf(current);
		const ids = [...current.scan_job_ids].sort();
		if (ids.length === 0) return viewOf(current);
		const scanJobs = await loadScanJobs(tx, ids, visible);
		if (scanJobs.length !== ids.length) return viewOf(current, ids.length);
		const ordered = ids.flatMap((id) => scanJobs.filter((j) => j.id === id));
		const advanced = await advanceScanProposal(tx, actor, current, ordered, () => projectPlacement(tx, projectId));
		return viewOf(advanced, ordered.filter((j) => !j.execution_metadata?.repo_digest).length);
	});
}

/** The placement a project states — its cloud account and region — when that account is usable; else the default. */
async function projectPlacement(tx: Tx, projectId: string): Promise<ProposalPlacement | null> {
	const project = await loadProjectPlacement(tx, projectId);
	if (project?.cloud_identity_id) {
		const identity = (await getVerifiedCloudIdentities()).find((i) => i.id === project.cloud_identity_id);
		if (identity && isCloudOffered(identity.provider) && isPlacementProvider(identity.provider)) {
			return { identity_id: identity.id, provider: identity.provider, region: project.region };
		}
	}
	return defaultPlacement();
}

/**
 * How long after its create a project still lands as one. The create screen attaches within
 * seconds of making the project; the window only has to outlast a slow network and a reload.
 */
const LAND_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The Postgres code of a unique violation. */
const UNIQUE_VIOLATION = "23505";

/** True when `err`, or anything it wraps (drizzle puts the driver's error on `cause`), is a unique violation. */
function isUniqueViolation(err: unknown): boolean {
	return pgErrorCode(err) === UNIQUE_VIOLATION;
}

/** Whether two sets of scan job ids are the same set. */
function sameScans(a: readonly string[], b: readonly string[]): boolean {
	const left = [...new Set(a)].sort();
	const right = [...new Set(b)].sort();
	return left.length === right.length && left.every((id, i) => id === right[i]);
}

/** {@link landingOf}'s answer, with where the project runs when it is still to be attached. */
type LandingRead =
	| { state: "attached"; proposal_id: string; scan_job_ids: string[] }
	| { state: "unattached"; placement: { cloud_identity_id: string | null; region: string } }
	| { state: "not_new" };

/**
 * The proposal a create landed with: an import's, named by its scans; a description's, by its id
 * (origin `agent`). `null` asks only whether either kind is on the project.
 */
type LandingMatch = { kind: "scans"; scanIds: readonly string[] } | { kind: "described"; proposalId: string } | null;

/** Whether `p` is the proposal `match` names; see {@link LandingMatch}. */
function landsWith(p: DesignProposal, match: LandingMatch): boolean {
	if (match === null) return p.origin === "scan" || p.origin === "agent";
	if (match.kind === "scans") return p.origin === "scan" && sameScans(p.scan_job_ids, match.scanIds);
	return p.origin === "agent" && p.id === match.proposalId;
}

/**
 * How `projectId` lands for `actor`. A project lands as a create only for the person who made it,
 * within {@link LAND_WINDOW_MS} of making it, and only with the proposal it was made from — the one
 * of its scans, or the one its description filled in: `attached` when that proposal is on it and
 * still open, `unattached` when it has none at all. Anything else — another person's project, an old
 * one, one with another proposal, one whose proposal was set aside — is `not_new`, and nothing is
 * attached to it or said about a create.
 */
async function landingOf(tx: Tx, actor: Actor, projectId: string, match: LandingMatch): Promise<LandingRead> {
	const project = await loadProjectLanding(tx, projectId);
	if (!project || project.user_id !== actor.userId) return { state: "not_new" };
	if (Date.now() - project.created_at.getTime() > LAND_WINDOW_MS) return { state: "not_new" };
	const proposals = await findProjectProposals(tx, projectId);
	if (proposals.length === 0) {
		return { state: "unattached", placement: { cloud_identity_id: project.cloud_identity_id, region: project.region } };
	}
	const own = proposals.find((p) => p.status !== "closed" && landsWith(p, match));
	return own && proposals.length === 1
		? { state: "attached", proposal_id: own.id, scan_job_ids: [...own.scan_job_ids] }
		: { state: "not_new" };
}

/**
 * How a project lands on its board (contract `ProjectLanding`): what the landing notice asks before
 * it says "Created …" or offers the attach. Read beside the board's proposal read, so it needs what
 * that read needs; a project the reader cannot see is `not_new`.
 */
export async function readProjectLanding(projectId: string): Promise<ProjectLanding> {
	const actor = await currentActor();
	const read = await withActorScope(actor, (tx) => landingOf(tx, actor, projectId, null));
	return read.state === "unattached" ? { state: "unattached" } : read;
}

/**
 * Attaches the proposal for a set of scans to a project (contract `AttachScanProposal`, the create
 * flow's Create and the board's "Attach the proposal"). It is honoured only for a project the caller
 * has just created and that has no other proposal ({@link landingOf}). The proposal is made (or
 * found) for the caller's scans exactly as the screen read it, so nothing is inferred twice; it is
 * attached in whatever state it is in; and it is placed where the project runs.
 *
 * IDEMPOTENT: the same scans on the same project answer the proposal already there — read before
 * anything is made, so a retry after an attach that did commit neither inserts nor infers. Two
 * attaches racing past that read meet the one-open-proposal index, and the loser answers what the
 * project then holds. Attaching needs the project's `edit` permission — the same bar as deciding on it.
 */
export async function attachScanProposal(raw: AttachScanProposalInput): Promise<AttachScanProposalResult> {
	const input = attachScanProposalSchema.parse(raw);
	await authorizeRead("edit", { type: "project", id: input.project_id });
	const actor = await currentActor();
	const before = await withActorScope(actor, (tx) => landingOf(tx, actor, input.project_id, { kind: "scans", scanIds: input.scan_job_ids }));
	if (before.state === "attached") return { ok: true, proposal_id: before.proposal_id, placement: "placed" };
	if (before.state === "not_new") return { ok: false, reason: "not_new" };

	const state = await scanProposalState(input.scan_job_ids);
	if (!state) return { ok: false, reason: "not_found" };
	let attached: DesignProposal | null;
	try {
		attached = await withActorScope(actor, async (tx) => {
			await lockProposalKey(tx, `proposal-row:${state.row.id}`);
			return attachProposalToProject(tx, state.row.id, input.project_id);
		});
	} catch (err) {
		if (!isUniqueViolation(err)) throw err;
		attached = null;
	}
	if (!attached) {
		const after = await withActorScope(actor, (tx) =>
			landingOf(tx, actor, input.project_id, { kind: "scans", scanIds: input.scan_job_ids }),
		);
		return after.state === "attached"
			? { ok: true, proposal_id: after.proposal_id, placement: "placed" }
			: { ok: false, reason: after.state === "not_new" ? "not_new" : "not_found" };
	}
	return { ok: true, proposal_id: attached.id, placement: await placeAttached(attached, before.placement) };
}

/**
 * Places a just-attached proposal where its project runs, and says whether it is there. A project
 * with no account leaves it unpriced (that is its placement). A scanning proposal is placed when a
 * read finishes it (`projectPlacement`), so here it is only asked whether the account is usable.
 */
async function placeAttached(
	attached: DesignProposal,
	target: { cloud_identity_id: string | null; region: string },
): Promise<"placed" | "not_placed"> {
	const identityId = target.cloud_identity_id;
	if (identityId === null) return "placed";
	if (attached.status !== "ready") {
		const usable = (await getVerifiedCloudIdentities()).find((i) => i.id === identityId);
		return usable && isCloudOffered(usable.provider) && isPlacementProvider(usable.provider) ? "placed" : "not_placed";
	}
	const placed = attached.changeset?.placement ?? null;
	if (placed !== null && placed.identity_id === identityId && placed.region === target.region) return "placed";
	const res = await placeProposal({
		proposal_id: attached.id,
		revision: attached.revision,
		identity_id: identityId,
		region: target.region,
	});
	return res.ok ? "placed" : "not_placed";
}

/** A described proposal as stored, and whether the board's design validator accepted it. */
export interface StoredDescribedProposal {
	proposalId: string;
	changeset: ProposalChangeset;
	checked: boolean;
}

/**
 * Stores what a description proposes (Describe it, create-project SPEC §3) as a `ready` proposal of
 * origin `agent`, made for the caller and attached to nothing: the same changeset the scan path
 * materialises (`materialiseChangeset`), with no scans and no sources, and the description's words
 * as each change's reason. It is stored UNPLACED and unpriced: the screen prices it for the account
 * the person picks (`proposals.price`), and Create places it there, so no account or price is read
 * here. Before it is stored, the proposed components are put through the board's design check
 * (`designSaveSchema`, the check `validate_design` runs), so `checked` says what the screen may claim.
 *
 * RETENTION. In the same transaction, the caller's previous unattached described proposal in this
 * organization is deleted, so a person holds at most one; an unattached one is deleted by the
 * reconcile loop's `described-proposal-sweep` within 24 hours (lib/proposals/describe-sweep.ts); and
 * account erasure deletes the unattached ones (lib/privacy/erasure-plan.ts). The person's text is
 * never stored: only the bounded answer (lib/scanner/describe.ts) — per component its kind, engine,
 * size, name, confidence and reason (their own words when the model quoted them, else its rationale).
 *
 * The caller has authorized `create` on projects and metered the model call; nothing here calls a model.
 */
export async function storeDescribedProposal(
	actor: Pick<Actor, "orgId" | "userId">,
	described: DescribedInference,
	usage: { model: string; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number },
): Promise<StoredDescribedProposal> {
	const proposalId = randomUUID();
	const provider = shapeProvider();
	const changeset = materialiseChangeset({
		proposalId,
		revision: 1,
		baseDesignRevision: null,
		inferences: [described.inference],
		sources: [],
		evidence: described.evidence,
		placement: null,
		shapeProvider: provider,
		prices: null,
	});
	const design = mergeScansToFormData([{ stack: described.inference.stack, repoUrl: "" }], {
		identityId: "unplaced",
		provider,
	});
	const checked = designSaveSchema.safeParse(design).success;
	await withActorScope(actor, async (tx) => {
		await lockProposalKey(tx, `proposal-described:${actor.orgId}:${actor.userId}`);
		await deleteUnattachedDescribed(tx, actor.orgId, actor.userId);
		return insertProposal(tx, {
			id: proposalId,
			org_id: actor.orgId,
			origin: "agent",
			status: "ready",
			scan_job_ids: [],
			sources: [],
			inferred_stacks: [described.inference],
			evidence: described.evidence,
			changeset,
			revision: changeset.revision,
			model: usage.model,
			input_tokens: usage.inputTokens ?? null,
			output_tokens: usage.outputTokens ?? null,
			cached_input_tokens: usage.cachedInputTokens ?? null,
			created_by: actor.userId,
		});
	});
	return { proposalId, changeset, checked };
}

/** Whether `row` is the actor's own unattached, open described proposal. */
function ownDescribed(row: DesignProposal, actor: Pick<Actor, "orgId" | "userId">): boolean {
	return (
		row.origin === "agent" &&
		row.org_id === actor.orgId &&
		row.created_by === actor.userId &&
		row.project_id === null &&
		row.status !== "closed"
	);
}

/** Whether `row` was made more than `hours` ago. */
function olderThan(row: DesignProposal, hours: number): boolean {
	return row.created_at.getTime() < Date.now() - hours * 3_600_000;
}

/**
 * Whether the caller's described proposal can still be attached (contract `CheckDescribedProposal`):
 * asked by the create screen before it makes the project. Anything but the caller's own unattached
 * one inside {@link DESCRIBED_CHECK_WINDOW_HOURS} answers `expired`, which the screen says in place
 * with Fill in again. It reveals nothing a missing id would not: every refusal is the same answer.
 */
export async function checkDescribedProposal(raw: CheckDescribedProposalInput): Promise<CheckDescribedProposalResult> {
	const input = checkDescribedProposalSchema.parse(raw);
	const actor = await currentActor();
	const row = await withActorScope(actor, (tx) => findProposal(tx, input.proposal_id));
	if (row === null || !ownDescribed(row, actor) || olderThan(row, DESCRIBED_CHECK_WINDOW_HOURS)) {
		return { ok: false, reason: "expired" };
	}
	return { ok: true };
}

/**
 * Attaches a described proposal to the project the caller just created (contract
 * `AttachDescribedProposal`), under the same bar and the same binding as {@link attachScanProposal}:
 * `edit` on the project, and only a project the caller has just created that holds no other proposal
 * ({@link landingOf}) — anything else is `not_new`. Only the caller's own, unattached, open proposal
 * of origin `agent` in their organization is attached. One that is gone (swept, or replaced by a
 * newer Fill in) or older than {@link DESCRIBED_ATTACH_WINDOW_HOURS} answers `expired`; one that
 * exists but is not the caller's own unattached one answers `not_found`. It is placed where the
 * project runs ({@link placeAttached}), and the answer says whether it is there.
 *
 * IDEMPOTENT: the same proposal already on the project answers ok, read before anything is written;
 * two attaches racing past that read meet the one-open-proposal index, and the loser answers what the
 * project then holds.
 */
export async function attachDescribedProposal(raw: AttachDescribedProposalInput): Promise<AttachDescribedProposalResult> {
	const input = attachDescribedProposalSchema.parse(raw);
	await authorizeRead("edit", { type: "project", id: input.project_id });
	const actor = await currentActor();
	const match: LandingMatch = { kind: "described", proposalId: input.proposal_id };
	const before = await withActorScope(actor, (tx) => landingOf(tx, actor, input.project_id, match));
	if (before.state === "attached") return { ok: true, proposal_id: before.proposal_id, placement: "placed" };
	if (before.state === "not_new") return { ok: false, reason: "not_new" };

	let attached: DesignProposal | "expired" | "taken" | "already" | null;
	try {
		attached = await withActorScope(actor, async (tx) => {
			await lockProposalKey(tx, `proposal-row:${input.proposal_id}`);
			const row = await findProposal(tx, input.proposal_id);
			if (row === null) return "expired";
			// A concurrent replay that waited on the lock finds the first one's attach.
			if (row.project_id === input.project_id && ownDescribed({ ...row, project_id: null }, actor)) return "already";
			if (!ownDescribed(row, actor)) return null;
			if (olderThan(row, DESCRIBED_ATTACH_WINDOW_HOURS)) return "expired";
			if ((await findOpenProjectProposal(tx, input.project_id)) !== null) return "taken";
			return attachProposalToProject(tx, row.id, input.project_id);
		});
	} catch (err) {
		if (!isUniqueViolation(err)) throw err;
		attached = "taken";
	}
	if (attached === "expired") return { ok: false, reason: "expired" };
	if (attached === "already") return { ok: true, proposal_id: input.proposal_id, placement: "placed" };
	if (attached === "taken") {
		const after = await withActorScope(actor, (tx) => landingOf(tx, actor, input.project_id, match));
		return after.state === "attached"
			? { ok: true, proposal_id: after.proposal_id, placement: "placed" }
			: { ok: false, reason: "not_new" };
	}
	if (!attached) return { ok: false, reason: "not_found" };
	return { ok: true, proposal_id: attached.id, placement: await placeAttached(attached, before.placement) };
}

/**
 * Loads a proposal for a write, under the advisory lock its writers share, and checks the three
 * things every write checks: it exists for the reader, it has a changeset, and the caller was
 * looking at its current revision. Returns the row and its changeset, or the refusal.
 */
type Loaded = { ok: true; row: DesignProposal; changeset: ProposalChangeset } | { ok: false; reason: "not_found" | "not_ready" | "stale_revision" };

/** Applies {@link Loaded}'s three checks to a row; see {@link mayWrite} for who may write. */
async function checkWritable(row: DesignProposal | null, userId: string, revision: number): Promise<Loaded> {
	if (!row || !(await mayWrite(row, userId))) return { ok: false, reason: "not_found" };
	if (row.status !== "ready" || !row.changeset) return { ok: false, reason: "not_ready" };
	if (row.revision !== revision) return { ok: false, reason: "stale_revision" };
	return { ok: true, row, changeset: row.changeset };
}

/**
 * Materialises a proposal for another placement (contract `PlaceProposal`). The cloud account must
 * be one of the reader's verified accounts on an offered cloud. Decisions carry over by key; the
 * changes are priced again; nothing is scanned or inferred.
 */
export async function placeProposal(raw: PlaceProposalInput): Promise<ProposalChangeResult> {
	const input = placeProposalSchema.parse(raw);
	const actor = await currentActor();
	const identity = (await getVerifiedCloudIdentities()).find((i) => i.id === input.identity_id);
	return withActorScope(actor, async (tx) => {
		await lockProposalKey(tx, `proposal-row:${input.proposal_id}`);
		const loaded = await checkWritable(await findProposal(tx, input.proposal_id), actor.userId, input.revision);
		if (!loaded.ok) return loaded;
		if (!identity || !isCloudOffered(identity.provider) || !isPlacementProvider(identity.provider)) {
			return { ok: false, reason: "unusable_identity" };
		}
		const placement: ProposalPlacement = { identity_id: identity.id, provider: identity.provider, region: input.region };
		const changeset = materialiseChangeset({
			proposalId: loaded.row.id,
			revision: loaded.row.revision + 1,
			baseDesignRevision: loaded.changeset.base_design_revision,
			inferences: loaded.row.inferred_stacks,
			sources: loaded.row.sources,
			evidence: loaded.row.evidence,
			placement,
			shapeProvider: placement.provider,
			prices: await pricesFor(placement),
			previous: loaded.changeset.changes,
		});
		await updateProposal(tx, loaded.row.id, { changeset, revision: changeset.revision });
		return { ok: true, changeset };
	});
}

/**
 * What a proposal would cost on a placement, without placing it there (contract `PriceProposal`):
 * the same materialisation {@link placeProposal} writes, read and summed, never stored. Readable by
 * anyone who may read the proposal; the cloud account must be one of the reader's usable accounts.
 */
export async function priceProposal(raw: PriceProposalInput): Promise<ProposalPriceResult> {
	const input = priceProposalSchema.parse(raw);
	const actor = await currentActor();
	const row = await withActorScope(actor, (tx) => findProposal(tx, input.proposal_id));
	if (!row || !(await mayRead(row, actor.userId))) return { ok: false, reason: "not_found" };
	if (row.status !== "ready" || !row.changeset) return { ok: false, reason: "not_ready" };
	const identity = (await getVerifiedCloudIdentities()).find((i) => i.id === input.identity_id);
	if (!identity || !isCloudOffered(identity.provider) || !isPlacementProvider(identity.provider)) {
		return { ok: false, reason: "unusable_identity" };
	}
	const placement: ProposalPlacement = { identity_id: identity.id, provider: identity.provider, region: input.region };
	const changeset = materialiseChangeset({
		proposalId: row.id,
		revision: row.revision,
		baseDesignRevision: row.changeset.base_design_revision,
		inferences: row.inferred_stacks,
		sources: row.sources,
		evidence: row.evidence,
		placement,
		shapeProvider: placement.provider,
		prices: await pricesFor(placement),
		previous: row.changeset.changes,
	});
	const changes = changeset.changes.filter((c) => c.decision !== "rejected");
	const priced = changes.filter((c) => c.cost !== null);
	if (priced.length === 0) return { ok: true, placement, monthly: null, basis: null, changes };
	const monthly = priced.reduce((sum, c) => sum + (c.op === "DELETE" ? -1 : 1) * (c.cost?.monthly ?? 0), 0);
	const basis = priced.some((c) => c.cost?.basis === "fallback") ? "fallback" : "live";
	return { ok: true, placement, monthly, basis, changes };
}

/** One decision as {@link applyDecisions} takes it: a key, and what was decided. */
type Decision = DecideProposalChangesInput["decisions"][number];

/**
 * Who is deciding, as a change records it: the person, the credential they act through, and the
 * agent's OAuth client when an agent acts for them — so an agent's decision names both.
 */
function deciderOf(actor: Actor, at: Date): ProposalDecider {
	return {
		user_id: actor.userId,
		credential: actor.credential,
		client_id: actor.credential === "agent_oauth" ? (actor.credentialRef ?? null) : null,
		on_behalf_of_agent: actor.onBehalfOfAgent === true,
		decided_at: at.toISOString(),
	};
}

/**
 * The changes with `decisions` applied, each recording `decider`, or the refusal for the first
 * decision that cannot be: a key the changeset does not have, or an edit that is not a valid
 * configuration for its component (or renames it). Pure, so a batch is all-or-nothing by
 * construction: nothing is written unless every decision applied.
 */
function applyDecisions(
	changes: readonly ProposalChange[],
	decisions: readonly Decision[],
	decider: ProposalDecider,
): { ok: true; changes: ProposalChange[] } | { ok: false; reason: "unknown_change" | "invalid_payload"; key: string } {
	const byKey = new Map(decisions.map((d) => [d.key, d]));
	for (const d of decisions) {
		const target = changes.find((c) => c.key === d.key);
		if (!target) return { ok: false, reason: "unknown_change", key: d.key };
		if (d.decision === "edited" && editedPayloadProblem(target, d.payload) !== null) {
			return { ok: false, reason: "invalid_payload", key: d.key };
		}
	}
	return {
		ok: true,
		changes: changes.map((c) => {
			const d = byKey.get(c.key);
			if (!d) return c;
			return {
				...c,
				decision: d.decision,
				decided_by: decider,
				...(d.decision === "edited" ? { payload: d.payload } : {}),
			};
		}),
	};
}

/** Where a staged call stages: an environment of the proposal's project, or its default (null). */
interface StageRequest {
	environmentId: string | null;
}

/**
 * The one decision path every surface shares. Records `raw`'s decisions on one proposal at one
 * revision — every one, at the next revision, or none — and, with `stage`, writes the accepted and
 * edited changes into the project's staged changes in the same transaction (lib/proposals/stage.ts).
 */
async function decideOnRow(raw: DecideProposalChangesInput, stage: StageRequest | null): Promise<ProposalStagedResult> {
	const input = decideProposalChangesSchema.parse(raw);
	const actor = await currentActor();
	return withActorScope(actor, async (tx): Promise<ProposalStagedResult> => {
		await lockProposalKey(tx, `proposal-row:${input.proposal_id}`);
		const loaded = await checkWritable(await findProposal(tx, input.proposal_id), actor.userId, input.revision);
		if (!loaded.ok) return loaded;
		const applied = applyDecisions(loaded.changeset.changes, input.decisions, deciderOf(actor, new Date()));
		if (!applied.ok) return applied;
		const projectId = loaded.row.project_id;
		const staging: ProposalStaging = { project_id: projectId, environment_id: null, staged: [], unstaged: [] };
		if (stage !== null && projectId !== null) {
			const plan = stagingPlan(
				loaded.changeset.changes,
				applied.changes,
				input.decisions.map((d) => d.key),
			);
			// An unplaced changeset is shaped with a stand-in cloud account; staging it would put that
			// stand-in into the project's design. A change taken back can still be unstaged.
			if (plan.put.length > 0 && loaded.changeset.placement === null) return { ok: false, reason: "not_placed" };
			const environmentId = await stagingEnvironment(tx, projectId, stage.environmentId);
			if (environmentId === null) return { ok: false, reason: "unknown_environment" };
			// The board's own staging check (`stageChanges`, #8827): a staged change may name only a cloud
			// account the decider may use here, or one the project already stores. The same function, so
			// the CLI, an agent and the board refuse the same accounts at the same point.
			try {
				await assertDesignIdentitiesUsable(tx, stagedDesignOf(plan.put), {
					orgId: actor.orgId,
					personalAuthorId: personalIdentityAuthor(actor),
					existing: { projectId, environmentId },
				});
			} catch (e) {
				if (e instanceof CloudIdentityRefusedError) return { ok: false, reason: "unusable_identity" };
				throw e;
			}
			for (const change of plan.put) {
				await stageProposedChange(tx, {
					projectId,
					environmentId,
					component: stagedComponentOf(change),
					userId: actor.userId,
					change,
				});
			}
			for (const change of plan.drop) {
				await unstageComponent(tx, { projectId, environmentId, component: stagedComponentOf(change) });
			}
			staging.environment_id = environmentId;
			staging.staged = plan.put.map((c) => c.key);
			staging.unstaged = plan.drop.map((c) => c.key);
		}
		const changeset: ProposalChangeset = {
			...loaded.changeset,
			revision: loaded.row.revision + 1,
			changes: applied.changes,
		};
		await updateProposal(tx, loaded.row.id, { changeset, revision: changeset.revision });
		return { ok: true, changeset, staging };
	});
}

/**
 * Records decisions on one proposal at one revision (contract `DecideProposalChanges`): every one, at
 * the next revision, or none. The single-change call below is this with one decision, so the board,
 * a batch on the board ("Accept all", Discard), the CLI and an agent all decide through the same
 * checks, under the same lock, onto the same row ({@link decideOnRow}). Nothing is staged here: the
 * canvas applies accepted changes to its draft (decision R-1).
 */
export async function decideProposalChanges(raw: DecideProposalChangesInput): Promise<ProposalChangeResult> {
	const result = await decideOnRow(raw, null);
	if (result.ok) return { ok: true, changeset: result.changeset };
	// Without staging no staging refusal can arise; the narrowing says so to the compiler.
	if (result.reason === "unknown_environment" || result.reason === "not_placed") return { ok: false, reason: "not_found" };
	return result.key === undefined ? { ok: false, reason: result.reason } : { ok: false, reason: result.reason, key: result.key };
}

/**
 * {@link decideProposalChanges} for a surface with no draft — the CLI and an agent (#8730, founder
 * ruling 2026-12-04): the same decision, and in the same transaction every accepted or edited change
 * is staged in the project's `environmentId` (its default when null), and every change taken back is
 * unstaged. Nothing is applied. A proposal no project holds yet records the decisions and stages
 * nothing.
 */
export async function decideAndStageProposalChanges(
	raw: DecideProposalChangesInput,
	target: { environmentId: string | null },
): Promise<ProposalStagedResult> {
	return decideOnRow(raw, { environmentId: target.environmentId });
}

/**
 * Records one decision on one change (contract `DecideProposalChange`) and returns the changeset at
 * its new revision: {@link decideProposalChanges} with one decision.
 */
export async function decideProposalChange(raw: DecideProposalChangeInput): Promise<ProposalChangeResult> {
	const input = decideProposalChangeSchema.parse(raw);
	const decision: Decision =
		input.decision === "edited"
			? { key: input.key, decision: "edited", payload: input.payload }
			: { key: input.key, decision: input.decision };
	return decideProposalChanges({ proposal_id: input.proposal_id, revision: input.revision, decisions: [decision] });
}

/**
 * Sets a proposal aside (contract `SetProposalAside`): closes it, in any state but closed. Needs no
 * revision — whatever the changeset holds, the person has chosen to continue without it.
 */
export async function setProposalAside(raw: SetProposalAsideInput): Promise<SetProposalAsideResult> {
	const input = setProposalAsideSchema.parse(raw);
	const actor = await currentActor();
	return withActorScope(actor, async (tx) => {
		await lockProposalKey(tx, `proposal-row:${input.proposal_id}`);
		const row = await findProposal(tx, input.proposal_id);
		if (!row || row.status === "closed" || !(await mayWrite(row, actor.userId))) {
			return { ok: false, reason: "not_found" };
		}
		await updateProposal(tx, row.id, { status: "closed" });
		return { ok: true };
	});
}

/**
 * The open proposal's decisions that are staged rather than in a draft (#8826): each accepted or
 * edited change a staged row of the project holds. Only the CLI and agents stage a decision (the
 * board applies its own to its draft), so these are the changes decided elsewhere, and the board draws
 * them as decided, naming who decided. Empty for a reader who may not see the proposal.
 */
export async function readStagedProposalDecisions(projectId: string): Promise<StagedProposalDecision[]> {
	const actor = await currentActor();
	const found = await withActorScope(actor, async (tx) => {
		const row = await findOpenProjectProposal(tx, projectId);
		if (!row?.changeset) return null;
		return { row, staged: await loadStagedRows(tx, projectId, null) };
	});
	if (!found?.row.changeset || !(await mayRead(found.row, actor.userId))) return [];
	const decided = stagedDecisions(found.row.changeset.changes, found.staged);
	const names = await memberNames(
		actor.orgId,
		decided.flatMap(({ change }) => (change.decided_by ? [change.decided_by.user_id] : [])),
	);
	return decided.map(({ change, rows }) => {
		const by = change.decided_by;
		return {
			key: change.key,
			environment_ids: [...new Set(rows.flatMap((r) => (r.environment_id ? [r.environment_id] : [])))],
			decider: by
				? {
						name: names.get(by.user_id) ?? null,
						you: by.user_id === actor.userId,
						agent: by.credential === "agent_oauth" || by.on_behalf_of_agent,
					}
				: null,
		};
	});
}
