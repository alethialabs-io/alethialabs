"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { signedJob } from "@/lib/db/signed-job";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult, FieldRefusal } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import { AiBudgetError, type AiCharge, type AiHoldContext, assertAiAllowed, releaseAiHold } from "@/lib/billing/ai-guard";
import { meteringFailed, recordAiUsage } from "@/lib/billing/ai-quota";
import { assertJobQuotaAllowed } from "@/lib/billing/job-quota";
import { UsageLimitError } from "@/lib/billing/usage-guard";
import { type Tx, withActorScope } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { type LegacyScanProposalResult, readLegacyScanProposal, storeDescribedProposal } from "@/lib/proposals/server";
import { type DescribeAiRefusal, type ProposeCreateOutcome, proposeCreateSchema } from "@/lib/scanner/describe-contract";
import { type DescribeResult, describeProject, questionOf, toDescribedInference } from "@/lib/scanner/describe";
import { notifyScaler } from "@/lib/scaler";
import { assertScannableRepoUrl, RepoUrlRefusedError } from "@/lib/scanner/repo-url";
import { assertRepositorySizeAllowed, assertScanQuotaAllowed, RepositoryTooLargeError } from "@/lib/scanner/scan-limits";

/** What a scan is queued with besides the repository. */
export interface RepoScanOptions {
	ref?: string;
	/**
	 * A key the caller chose for this scan. A second call by the same person with the same key
	 * returns the first call's job, queues nothing and books no usage.
	 */
	idempotencyKey?: string;
}

/**
 * The value `jobs.idempotency_key` holds for a keyed scan: a SHA-256 over the org, the person and
 * the caller's key, so a key never matches another person's or another organisation's scan and the
 * caller's text is not stored.
 */
function scanKeyHash(orgId: string, userId: string, key: string): string {
	return createHash("sha256").update(`scan:${orgId}:${userId}:${key}`).digest("hex");
}

/**
 * Queues an ANALYZE_REPO job and returns its id. The caller must hold `create` on projects (a scan
 * proposes one), and the URL must be one a runner may clone (lib/scanner/repo-url.ts): both are
 * checked before anything else. THROWS the budget refusals as their own classes
 * ({@link AiBudgetError}, {@link UsageLimitError}) so each caller maps them in its own words. Not
 * exported: the two exports below are the callers, and each establishes the actor first.
 *
 * A keyed scan is looked up before the budget checks, and again under a transaction-scoped advisory
 * lock on the key before the insert, so two concurrent calls with one key queue one job. The jobs
 * table's idempotency index cannot do this alone: a scan has no project, and its NULL project id
 * makes every row distinct under that index.
 */
async function queueRepoScan(repoUrl: string, opts?: RepoScanOptions): Promise<{ jobId: string }> {
	// A scan infers a proposed project, so it asks for the verb creating one needs.
	const actor = await authorize("create", { type: "project" });
	if (!repoUrl.trim()) throw new Error("A repository URL is required.");
	const url = await assertScannableRepoUrl(repoUrl);
	const key = opts?.idempotencyKey ? scanKeyHash(actor.orgId, actor.userId, opts.idempotencyKey) : null;

	/** The keyed scan already queued under `key`, read in `tx`. */
	const findKeyed = async (tx: Tx, k: string) => {
		const [row] = await tx
			.select({ id: jobs.id })
			.from(jobs)
			.where(and(eq(jobs.job_type, "ANALYZE_REPO"), eq(jobs.idempotency_key, k)))
			.limit(1);
		return row?.id ?? null;
	};
	if (key) {
		const existing = await withActorScope(actor, (tx) => findKeyed(tx, key));
		if (existing) return { jobId: existing };
	}

	// The two scan ceilings of the abuse table (lib/scanner/scan-limits.ts) come before the AI budget
	// is reserved, so a refused scan holds no credits.
	await assertScanQuotaAllowed(actor.orgId);
	await assertRepositorySizeAllowed(url, actor.orgId);
	const charge = await assertAiAllowed(actor.orgId, "scan", actor.userId);
	await assertJobQuotaAllowed(actor.orgId);

	const queued = await withActorScope(actor, async (tx) => {
		if (key) {
			await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
			const existing = await findKeyed(tx, key);
			if (existing) return { id: existing, fresh: false };
		}
		const [job] = await tx
			.insert(jobs)
			.values(signedJob({
				user_id: actor.userId,
				job_type: "ANALYZE_REPO",
				initiated_by: "user",
				status: "QUEUED",
				config_snapshot: { repo_url: url, ...(opts?.ref ? { ref: opts.ref } : {}) },
				idempotency_key: key,
			}))
			.returning({ id: jobs.id });
		return { id: job.id, fresh: true };
	});
	if (!queued.fresh) return { jobId: queued.id };
	const jobId = queued.id;

	await recordAiUsage({
		orgId: actor.orgId,
		userId: actor.userId,
		kind: "scan",
		// Scan is the FIXED path — book the reserved nominal charge (SCAN_CREDITS).
		credits: charge.settle ? undefined : charge.credits,
		source: charge.source,
		refId: jobId,
	});
	notifyScaler();
	return { jobId };
}

/**
 * Queue an ANALYZE_REPO job: a runner clones the repo and statically parses it into
 * a RepoDigest (no repo code executed). Returns the job id to poll/stream. The repo
 * URL lives in config_snapshot; the runner resolves a git token via /git-token (which
 * falls back to config_snapshot.repo_url for project-less scan jobs).
 *
 * The assistant's `scan_repo` tool calls this in-process, so a refusal is a thrown message it can
 * relay. The console's import panel calls {@link startRepoScan} instead.
 *
 * Before anything is queued it applies the two scan ceilings (lib/scanner/scan-limits.ts): the Hobby
 * daily scan count and the repository size.
 */
export async function scanRepo(repoUrl: string, opts?: RepoScanOptions) {
	try {
		return await queueRepoScan(repoUrl, opts);
	} catch (e) {
		// Surface a clean budget message (never a raw AiBudgetError) so the caller can say
		// "You're out of AI usage…" with the reset time instead of a stack trace.
		if (e instanceof AiBudgetError) throw new Error(e.message);
		throw e;
	}
}

const startRepoScanInput = z.object({
	repoUrl: z.string().trim().min(1, "Pick a repository to import."),
	ref: z.string().trim().min(1).optional(),
});

/**
 * The import panel's "Scan repository" (#6131), through the mutation contract (ADR 0005 D4): the
 * same queue as {@link scanRepo}, answering `ActionResult` so the panel gets a pending state, a
 * double-submit guard and a readable refusal. A thrown message out of a `"use server"` export is a
 * digest in a production build, so the two budget refusals — the ones a user can act on — come back
 * as entitlement refusals in their own words; anything else is an unexpected error with a reference.
 */
export async function startRepoScan(
	raw: z.input<typeof startRepoScanInput>,
): Promise<ActionResult<{ jobId: string }>> {
	return defineAction({
		input: startRepoScanInput,
		run: async ({ input }) => {
			try {
				return await queueRepoScan(input.repoUrl, input.ref ? { ref: input.ref } : undefined);
			} catch (e) {
				if (e instanceof AiBudgetError) throw new ActionRefusal("entitlement", e.message, "ai");
				if (e instanceof UsageLimitError) throw new ActionRefusal("entitlement", e.message, "jobs");
				if (e instanceof RepoUrlRefusedError) throw new FieldRefusal({ repoUrl: [e.message] }, e.message);
				if (e instanceof RepositoryTooLargeError) throw new FieldRefusal({ repoUrl: [e.message] }, e.message);
				throw e;
			}
		},
	})(raw);
}

/**
 * Multi-repo proposal: every scan job in `jobIds`, inferred once each and MERGED into one project
 * (union backing needs, one source_repos row per repo — see mergeScansToFormData), stored so a
 * second read calls no model (lib/proposals/server.ts). Any job still without a digest answers
 * PENDING with its status; the caller polls until all are ready. The same states as
 * `readScanProposal` (lib/rpc/procedures/projects.ts), which is this read for one job.
 */
export async function getMergedScanProposal(jobIds: string[]): Promise<LegacyScanProposalResult> {
	if (jobIds.length === 0) return { status: "NOT_FOUND" };
	return readLegacyScanProposal(jobIds);
}

/** Why the guard refused a Fill in, in the three cases the field words differently. */
function aiRefusalOf(e: AiBudgetError): DescribeAiRefusal {
	if (e.reason === "not_enabled") return "not_enabled";
	if (e.reason === "paused") return "paused";
	return "used";
}

/**
 * "Describe it" → Fill in (create-project SPEC §3, CP-01): reads a description of a project with the
 * model and answers what the create form takes from it. The caller must hold `create` on projects,
 * like a scan. The call is metered as an assistant turn: a hold is reserved before the model runs,
 * settled to its real cost after, and released if the call throws. An organization out of AI usage
 * gets the typed `out_of_ai` outcome with why and the time it clears, so the field can say so and
 * keep the text; it is not an error. A call that dies with its process leaves its hold to the
 * reconcile loop's `release-ai-holds` sweep (lib/reconcile/ai-holds.ts), which releases it after an hour. A description the model can place becomes a stored proposal (origin
 * `agent`, lib/proposals/server.ts `storeDescribedProposal`) that Create attaches to the project.
 *
 * At most one question: an answer that comes with the description is final, so a second answer
 * never asks again.
 */
export async function proposeCreate(
	raw: z.input<typeof proposeCreateSchema>,
): Promise<ActionResult<ProposeCreateOutcome>> {
	return defineAction({
		input: proposeCreateSchema,
		run: async ({ input }): Promise<ProposeCreateOutcome> => {
			const actor = await authorize("create", { type: "project" });
			let charge: AiCharge;
			try {
				charge = await assertAiAllowed(actor.orgId, "agent", actor.userId);
			} catch (e) {
				if (e instanceof AiBudgetError) return { kind: "out_of_ai", reason: aiRefusalOf(e), resetAt: e.resetAt };
				throw e;
			}
			const hold: AiHoldContext = { orgId: actor.orgId, userId: actor.userId, kind: "agent" };
			let described: DescribeResult;
			try {
				described = await describeProject(input.prompt, input.answer);
			} catch (e) {
				await releaseAiHold(charge, hold).catch(meteringFailed(actor.orgId));
				throw e;
			}
			await recordAiUsage({
				orgId: actor.orgId,
				userId: actor.userId,
				kind: "agent",
				// Metered: no explicit credits, so they are derived from this call's real cost.
				source: charge.source,
				holdId: charge.settle ? charge.holdId : undefined,
				model: described.model,
				inputTokens: described.inputTokens,
				outputTokens: described.outputTokens,
				cachedInputTokens: described.cachedInputTokens,
			}).catch(meteringFailed(actor.orgId));

			const project = described.project;
			if (!project.describes_a_project) return { kind: "unclear" };
			const question = input.answer ? null : questionOf(project);
			if (question) return { kind: "question", question };
			const texts = input.answer ? [input.prompt, input.answer] : [input.prompt];
			const inference = toDescribedInference(project, texts);
			const stored = await storeDescribedProposal(actor, inference, {
				model: described.model,
				inputTokens: described.inputTokens,
				outputTokens: described.outputTokens,
				cachedInputTokens: described.cachedInputTokens,
			});
			return {
				kind: "filled",
				proposalId: stored.proposalId,
				name: inference.name,
				area: inference.area,
				areaQuote: inference.areaQuote,
				changeset: stored.changeset,
				checked: stored.checked,
			};
		},
	})(raw);
}
