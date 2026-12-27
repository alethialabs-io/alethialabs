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
// RECORDED. Every end is an activity entry (`verify_exception.ended` on the job, with the note as its
// reason), so the organization's activity log says who ended which exception and why.

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { tryProvisionProject } from "@/app/server/actions/projects";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorize, currentActor } from "@/lib/authz/guard";
import { withScope } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import {
	DEFAULT_EXCEPTION_CAP_HOURS,
	EXCEPTION_REASON_MAX,
	resolveExceptionEnd,
} from "@/lib/evidence/exception-policy";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { readJob } from "@/lib/rpc/procedures/jobs";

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

			const now = new Date();
			const end = resolveExceptionEnd(input.hours !== undefined ? { hours: input.hours } : { endsAt: input.endsAt ?? "" }, {
				now,
				capHours: DEFAULT_EXCEPTION_CAP_HOURS,
			});
			if (!end.ok) throw new ActionRefusal("conflict", LENGTH_REFUSAL[end.reason]);

			const actor = await currentActor();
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
					.select({ projectId: jobs.project_id, override: jobs.verify_override })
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
			const [written] = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
				tx
					.update(jobs)
					.set({ verify_override: ended })
					.where(and(visible, sql`coalesce(${jobs.verify_override} ->> 'ended_at', '') = ''`))
					.returning({ id: jobs.id }),
			);
			if (!written) throw new ActionRefusal("conflict", "This exception has already ended.");

			recordActivity(actor, "verify_exception.ended", { type: "job", id: input.jobId }, note ? { reason: note } : undefined);
			return { jobId: input.jobId, endedAt: ended.ended_at };
		},
	})(raw);
}
