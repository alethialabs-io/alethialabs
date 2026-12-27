"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page's writes to a verification exception (#10095).
//
// GRANTING ONE (S2). From a deploy that stopped on failed checks, a person may queue a new deploy of
// the same reviewed plan with an exception for exactly those checks. It is ONE step: the exception is
// written in the deploy's own insert (`provisionProject`'s `verifyOverride`), so the job is never
// queued without it and no runner can claim it first. The checks excepted must be ones the plan's
// report failed (a plan with no report may only except the gate's own "plan unavailable" control);
// the reason is required; the length is a preset or an exact end, bounded by the organization's
// maximum (`resolveExceptionEnd`, lib/evidence/exception-policy.ts). Every rule a deploy already has
// still applies: deploy permission, a plan that is still current, usage and quota. A console deploy
// waits for no approval, so nothing here promises one.
//
// ENDING ONE (S3). An exception is the time-boxed waiver a deploy recorded (`jobs.verify_override`);
// it stays "in force" on the page until it expires. Ending it early is a one-way door: the override
// keeps its controls, reason, author and original expiry — the record of what was allowed — and gains
// `ended_by`, `ended_at` and an optional `ended_note`. From then on the roll-up does not read it as in
// force (`waiverInForce`, lib/queries/evidence.ts), and a runner that has not yet run the job will not
// apply it (`Override.Covers`, packages/core/verify/override.go). Nothing in the running environment
// changes: the next deploy simply stops on the control unless the design is fixed.
//
// WHO MAY. Ending an exception is a deploy decision about the environment it covers, so it needs
// `deploy` on that job's project — the permission that let someone deploy with it in the first place.
// An org-level exception (a job with no project) is not on the Evidence page and is refused here as
// not found, rather than guessed at with an org-wide permission. The job must also be visible to the
// actor (the job visibility rule) and in the addressed org; anything else is "not found".
//
// RENEWING ONE (S4). An exception is read at a deploy's gate, from that deploy's own row, so the one
// that already ran cannot be stretched. Renewing writes the exception the environment's NEXT deploy
// carries — the same checks, a new reason, a new end counted from the current one (so it can never end
// sooner than what it renews) and bounded from now by the organization's limit — and that deploy takes
// it in its own insert (lib/evidence/pending-exception.ts). Only an exception still in force can be
// renewed; renewing again replaces the waiting renewal, withdrawing it cancels it, and ending the
// exception cancels it too, because an ended exception has nothing left to renew.
//
// RECORDED. Every end is an activity entry (`verify_exception.ended` on the job, with the note as its
// reason), so the organization's activity log says who ended which exception and why. So is every
// grant (`verify_exception.created`), renewal (`verify_exception.renewed`) and withdrawn renewal
// (`verify_exception.renewal_withdrawn`), each with its reason.

import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { tryProvisionProject } from "@/app/server/actions/projects";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorize, currentActor } from "@/lib/authz/guard";
import { withScope } from "@/lib/db";
import { environmentPendingExceptions, jobs } from "@/lib/db/schema";
import { EXCEPTION_REASON_MAX, resolveExceptionEnd } from "@/lib/evidence/exception-policy";
import {
	cancelPendingRenewal,
	readExceptionCapHours,
	writePendingRenewal,
} from "@/lib/evidence/pending-exception";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { pgErrorCode } from "@/lib/db/pg-error";
import { readJob } from "@/lib/rpc/procedures/jobs";

/** Postgres's unique-violation SQLSTATE: the one-open-renewal index refused a second open row. */
const UNIQUE_VIOLATION = "23505";

/** The fail-closed apply backstop's control (Go `verify.ControlPlanUnavailable`): what a plan with no report fails. */
const PLAN_UNAVAILABLE = "GATE-PLAN-UNAVAILABLE";

const grantInput = z
	.object({
		/** The attempt that stopped: the PLAN whose checks failed, or the DEPLOY that stopped on them. */
		jobId: z.string().uuid(),
		controls: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
		reason: z.string().trim().min(1).max(EXCEPTION_REASON_MAX),
		hours: z.number().positive().max(24 * 366).optional(),
		endsAt: z.string().datetime({ offset: true }).optional(),
	})
	.refine((v) => (v.hours === undefined) !== (v.endsAt === undefined), {
		message: "Choose how long the exception lasts.",
	});

/** The refusal sentence for a length the policy refused. */
const LENGTH_REFUSAL = {
	invalid: "Choose how long the exception lasts.",
	"too-short": "An exception lasts at least an hour.",
	"over-cap": "That is longer than your organization allows for an exception.",
} as const;

/**
 * Queues a deploy of the stopped attempt's reviewed plan with a verification exception for `controls`,
 * written in the same insert. Refuses as `not-found` when the attempt is not the actor's to see, as
 * `invalid` when a control is not one the plan failed or the length is out of bounds, and with the
 * deploy's own sentence when the deploy itself is refused (a stale plan says to plan again).
 */
export async function deployWithExceptionAction(raw: z.input<typeof grantInput>) {
	return defineAction({
		input: grantInput,
		run: async ({ input }) => {
			const attempt = await readJob(input.jobId);
			if (!attempt || !attempt.project_id) throw new ActionRefusal("not-found", "Job not found.");
			const planJobId = attempt.job_type === "PLAN" ? attempt.id : attempt.job_type === "DEPLOY" ? attempt.plan_job_id : null;
			if (!planJobId) throw new ActionRefusal("conflict", "Only a stopped plan or deploy can be deployed with an exception.");
			const plan = planJobId === attempt.id ? attempt : await readJob(planJobId);
			if (!plan || plan.job_type !== "PLAN" || plan.project_id !== attempt.project_id) {
				throw new ActionRefusal("not-found", "Job not found.");
			}

			// Only what the plan actually failed may be excepted: an exception names a known failure,
			// never a blanket pass. A plan with no report fails the gate's own control, and only that.
			const report = plan.execution_metadata?.verify_result ?? null;
			const failing = new Set(report ? report.controls.filter((c) => c.status === "fail").map((c) => c.id) : [PLAN_UNAVAILABLE]);
			const controls = [...new Set(input.controls)];
			if (controls.some((id) => !failing.has(id))) {
				throw new ActionRefusal("conflict", "An exception can only cover checks this plan failed.");
			}

			const actor = await currentActor();
			const capHours = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
				readExceptionCapHours(tx, actor.orgId),
			);
			const now = new Date();
			const end = resolveExceptionEnd(input.hours !== undefined ? { hours: input.hours } : { endsAt: input.endsAt ?? "" }, {
				now,
				capHours,
			});
			if (!end.ok) throw new ActionRefusal("conflict", LENGTH_REFUSAL[end.reason]);

			const result = await tryProvisionProject(attempt.project_id, plan.id, null, plan.environment_id, null, null, {
				controls,
				reason: input.reason,
				by: actor.userId,
				expiry: end.endsAt.toISOString(),
			});
			if (!result.ok) throw new ActionRefusal("conflict", result.error);

			recordActivity(actor, "verify_exception.created", { type: "job", id: result.jobId }, { reason: input.reason });
			return { jobId: result.jobId, endsAt: end.endsAt.toISOString() };
		},
	})(raw);
}

/** The longest note an end may carry (the same bound as an exception's reason). */
const NOTE_MAX = 500;

const endInput = z.object({
	jobId: z.string().uuid(),
	note: z.string().trim().max(NOTE_MAX).optional(),
});

/**
 * Ends a verification exception now. Refuses as `not-found` when the job is not the actor's to see,
 * has no exception, or is org-level; as `conflict` when the exception already ended or expired.
 */
export async function endExceptionAction(raw: z.input<typeof endInput>) {
	return defineAction({
		input: endInput,
		run: async ({ input }) => {
			const scope = await currentActor();
			const visible = and(eq(jobs.id, input.jobId), eq(jobs.org_id, scope.orgId), await jobVisibleTo(scope));
			if (!visible) throw new Error("no tenancy predicate");

			const [job] = await withScope({ ownerId: scope.userId, orgId: scope.orgId }, (tx) =>
				tx
					.select({ projectId: jobs.project_id, environmentId: jobs.environment_id, override: jobs.verify_override })
					.from(jobs)
					.where(visible)
					.limit(1),
			);
			if (!job?.override || !job.projectId) throw new ActionRefusal("not-found", "Exception not found.");

			// The gate: deploy on the project the exception covers.
			const actor = await authorize("deploy", { type: "project", id: job.projectId });

			const o = job.override;
			const now = new Date();
			if (o.ended_at || (o.expiry && !(Date.parse(o.expiry) > now.getTime()))) {
				throw new ActionRefusal("conflict", "This exception has already ended.");
			}
			const note = input.note ? input.note : undefined;
			const ended = {
				...o,
				ended_by: actor.userId,
				ended_at: now.toISOString(),
				...(note ? { ended_note: note } : {}),
			};
			// Conditional on "not ended yet": two people ending it at once write it once, and the second
			// is told so rather than overwriting the first's record.
			const environmentId = job.environmentId;
			const [written] = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
				const rows = await tx
					.update(jobs)
					.set({ verify_override: ended })
					.where(and(visible, sql`coalesce(${jobs.verify_override} ->> 'ended_at', '') = ''`))
					.returning({ id: jobs.id });
				// An ended exception has nothing left to renew: a renewal of it waiting for the next
				// deploy is withdrawn in the same transaction.
				if (rows.length > 0 && environmentId) {
					await tx
						.update(environmentPendingExceptions)
						.set({ cancelled_at: sql`now()`, cancelled_by: actor.userId })
						.where(
							and(
								eq(environmentPendingExceptions.environment_id, environmentId),
								eq(environmentPendingExceptions.renews_job_id, input.jobId),
								isNull(environmentPendingExceptions.consumed_at),
								isNull(environmentPendingExceptions.cancelled_at),
							),
						);
				}
				return rows;
			});
			if (!written) throw new ActionRefusal("conflict", "This exception has already ended.");

			recordActivity(actor, "verify_exception.ended", { type: "job", id: input.jobId }, note ? { reason: note } : undefined);
			return { jobId: input.jobId, endedAt: ended.ended_at };
		},
	})(raw);
}

const renewInput = z
	.object({
		/** The deploy whose exception is renewed: the one in force on the environment. */
		jobId: z.string().uuid(),
		reason: z.string().trim().min(1).max(EXCEPTION_REASON_MAX),
		hours: z.number().positive().max(24 * 366).optional(),
		endsAt: z.string().datetime({ offset: true }).optional(),
	})
	.refine((v) => (v.hours === undefined) !== (v.endsAt === undefined), {
		message: "Choose how long the exception lasts.",
	});

/**
 * Renews the exception recorded on `jobId` for the environment's next deploy: the same checks, the new
 * reason, an end counted from the current one and bounded by the organization's limit. Refuses as
 * `not-found` when the job is not the actor's to see or carries no exception, and as `conflict` when
 * the exception has ended or expired, has no end to count from, or the length is out of bounds.
 */
export async function renewExceptionAction(raw: z.input<typeof renewInput>) {
	return defineAction({
		input: renewInput,
		run: async ({ input }) => {
			const scope = await currentActor();
			const visible = and(eq(jobs.id, input.jobId), eq(jobs.org_id, scope.orgId), await jobVisibleTo(scope));
			if (!visible) throw new Error("no tenancy predicate");
			const [job] = await withScope({ ownerId: scope.userId, orgId: scope.orgId }, (tx) =>
				tx
					.select({
						projectId: jobs.project_id,
						environmentId: jobs.environment_id,
						jobType: jobs.job_type,
						override: jobs.verify_override,
					})
					.from(jobs)
					.where(visible)
					.limit(1),
			);
			if (!job?.override || !job.projectId || !job.environmentId || job.jobType !== "DEPLOY") {
				throw new ActionRefusal("not-found", "Exception not found.");
			}
			const { projectId, environmentId, override } = job;

			// The gate: deploy on the project — renewing decides what the next deploy may let through.
			const actor = await authorize("deploy", { type: "project", id: projectId });

			const now = new Date();
			const currentEnd = override.expiry ? Date.parse(override.expiry) : Number.NaN;
			if (override.ended_at || (Number.isFinite(currentEnd) && !(currentEnd > now.getTime()))) {
				throw new ActionRefusal("conflict", "This exception has already ended.");
			}
			if (!Number.isFinite(currentEnd)) throw new ActionRefusal("conflict", "This exception has no end to renew from.");

			// Two renewals at once: the second finds the first's row only after it commits, and the one-open
			// index refuses its insert. That person is told someone else renewed it, not shown a failure.
			const result = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
				const capHours = await readExceptionCapHours(tx, actor.orgId);
				const end = resolveExceptionEnd(input.hours !== undefined ? { hours: input.hours } : { endsAt: input.endsAt ?? "" }, {
					now,
					from: new Date(currentEnd),
					capHours,
				});
				if (!end.ok) throw new ActionRefusal("conflict", LENGTH_REFUSAL[end.reason]);
				const renewal = await writePendingRenewal(tx, {
					orgId: actor.orgId,
					projectId,
					environmentId,
					controls: override.controls,
					reason: input.reason,
					by: actor.userId,
					expiry: end.endsAt,
					renewsJobId: input.jobId,
				});
				return { renewalId: renewal.id, endsAt: renewal.expiry };
			}).catch((err: unknown) => {
				if (pgErrorCode(err) === UNIQUE_VIOLATION) {
					throw new ActionRefusal("conflict", "Someone renewed this exception at the same time. Open it again to see theirs.");
				}
				throw err;
			});

			recordActivity(actor, "verify_exception.renewed", { type: "job", id: input.jobId }, { reason: input.reason });
			return result;
		},
	})(raw);
}

const withdrawInput = z.object({ renewalId: z.string().uuid() });

/**
 * Withdraws a renewal before a deploy carried it. Refuses as `not-found` when it is not the actor's to
 * see, and as `conflict` when a deploy already carried it or it was replaced or withdrawn.
 */
export async function withdrawRenewalAction(raw: z.input<typeof withdrawInput>) {
	return defineAction({
		input: withdrawInput,
		run: async ({ input }) => {
			const scope = await currentActor();
			// Row-level security bounds the read to the actor's organization.
			const [row] = await withScope({ ownerId: scope.userId, orgId: scope.orgId }, (tx) =>
				tx
					.select({
						projectId: environmentPendingExceptions.project_id,
						environmentId: environmentPendingExceptions.environment_id,
						renewsJobId: environmentPendingExceptions.renews_job_id,
					})
					.from(environmentPendingExceptions)
					.where(and(eq(environmentPendingExceptions.id, input.renewalId), eq(environmentPendingExceptions.org_id, scope.orgId)))
					.limit(1),
			);
			if (!row) throw new ActionRefusal("not-found", "Renewal not found.");
			const actor = await authorize("deploy", { type: "project", id: row.projectId });
			const withdrawn = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
				cancelPendingRenewal(tx, row.environmentId, actor.userId, input.renewalId),
			);
			if (!withdrawn) throw new ActionRefusal("conflict", "This renewal is no longer waiting.");
			recordActivity(
				actor,
				"verify_exception.renewal_withdrawn",
				row.renewsJobId ? { type: "job", id: row.renewsJobId } : { type: "project", id: row.projectId },
			);
			return { renewalId: input.renewalId };
		},
	})(raw);
}
