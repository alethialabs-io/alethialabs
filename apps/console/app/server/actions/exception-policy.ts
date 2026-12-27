"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Setting how long a verification exception may last in the organization (#10095, S4). An owner's
// decision (`org:manage_exceptions`, owner-only by default): every grant, renewal and recorded override
// is bounded by it on the server (lib/evidence/exception-policy.ts). Lowering it ends nothing already
// granted; it bounds the next one. One Activity entry per change, saying the new limit.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { recordActivity } from "@/lib/authz/activity";
import { authorize } from "@/lib/authz/guard";
import { withActorScope } from "@/lib/db";
import { EXCEPTION_CAP_RANGE } from "@/lib/evidence/exception-policy";
import { readExceptionPolicy, writeExceptionPolicy } from "@/lib/evidence/pending-exception";

const policyInput = z.object({
	/** The longest an exception may run, in whole hours; null returns it to the default (7 days). */
	maxHours: z.number().int().min(EXCEPTION_CAP_RANGE.min).max(EXCEPTION_CAP_RANGE.max).nullable(),
});

/** Sets the organization's exception limit and returns the policy after the change. */
export async function setExceptionPolicyAction(raw: z.input<typeof policyInput>) {
	return defineAction({
		input: policyInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_exceptions", { type: "org" });
			const policy = await withActorScope(actor, async (tx) => {
				await writeExceptionPolicy(tx, actor.orgId, actor.userId, input.maxHours);
				return readExceptionPolicy(tx, actor.orgId);
			});
			recordActivity(
				actor,
				"update_exception_policy",
				{ type: "org", id: actor.orgId },
				{ reason: input.maxHours === null ? "default (168 hours)" : `${input.maxHours} hours` },
			);
			return policy;
		},
	})(raw);
}
