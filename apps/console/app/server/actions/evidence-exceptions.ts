"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page's writes to a verification exception (#10095).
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
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorize, currentActor } from "@/lib/authz/guard";
import { withScope } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";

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
