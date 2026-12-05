"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// An owner changing the organization's second-factor and session-lifetime policy (EDN-E9; editions
// identity spec §3.1, §9.2 Q34, §9.3 Q35). The page's read is `lib/rpc/procedures/sign-in-policy.ts`
// (`readSignInPolicy`), served over GET.
//
// This action is the console's door to the one write path, `updateSignInPolicyAs` in
// lib/sign-in-policy/write.ts, which the CLI route and the approval of an agent's request also call.
// It adds the PDP's `member:manage_members` in front of it, so the organization's own sign-in policy
// also holds for the owner making the change. The enterprise session-policy module behind the write
// decides every rule that matters: owners only, the bounds, the plan (the second-factor settings
// need `requireSecondFactor`, Pro and up; the lifetimes need `sessionPolicy`, Enterprise; switching
// either off never needs a plan, so a lapsed organization keeps what it set and can still relax it),
// and an owner holding the factor they are about to require. With no enterprise module the write
// answers the plan refusal.

import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import { authorizeQuiet } from "@/lib/authz/guard";
import type { SignInPolicyView } from "@/lib/rpc/procedures/sign-in-policy";
import { updateSignInPolicyAs } from "@/lib/sign-in-policy/write";
import { type SignInPolicyUpdateInput, signInPolicyUpdateSchema } from "@/lib/validations/sign-in-policy";

/**
 * Changes the addressed organization's second-factor and session-lifetime settings. Only the
 * settings sent change. Answers the policy now in force.
 */
export async function updateSignInPolicy(raw: SignInPolicyUpdateInput): Promise<ActionResult<SignInPolicyView>> {
	return defineAction({
		input: signInPolicyUpdateSchema,
		run: async ({ input }) => {
			const actor = await authorizeQuiet("manage_members", { type: "member" });
			return (await updateSignInPolicyAs(actor, input)).policy;
		},
	})(raw);
}
