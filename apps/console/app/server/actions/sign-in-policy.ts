"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// An owner changing the organization's second-factor and session-lifetime policy (EDN-E9; editions
// identity spec §3.1, §9.2 Q34, §9.3 Q35). The page's read is `lib/rpc/procedures/sign-in-policy.ts`
// (`readSignInPolicy`), served over GET.
//
// The change is performed by the enterprise session-policy module, reached through
// `callSessionPolicyEndpoint` as the signed-in owner. The module decides every rule that matters:
// owners only, the bounds, the plan (the second-factor settings need `requireSecondFactor`, Pro and
// up; the lifetimes need `sessionPolicy`, Enterprise; switching either off never needs a plan, so a
// lapsed organization keeps what it set and can still relax it), and an owner holding the factor
// they are about to require. This action adds the PDP's `member:manage_members` in front of it, so
// the organization's own sign-in policy also holds for the owner making the change, and records the
// change in the activity log. With no enterprise module there is no endpoint and the action answers
// the plan refusal.

import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeQuiet } from "@/lib/authz/guard";
import { callSessionPolicyEndpoint, type SignInPolicyView } from "@/lib/rpc/procedures/sign-in-policy";
import { type SignInPolicyUpdateInput, signInPolicyUpdateSchema } from "@/lib/validations/sign-in-policy";

/** A property of an unknown value, when it is an object that has it. */
function prop(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** Minutes, or null. Anything else in the module's answer is a broken answer. */
function minutesOrNull(value: unknown): number | null {
	if (value === null) return null;
	if (typeof value === "number" && Number.isInteger(value)) return value;
	throw new Error("sign-in-policy: the module answered a policy without its lifetimes");
}

/** The module's answer, read as the policy now in force. */
function readView(value: unknown): SignInPolicyView {
	const flag = (key: string): boolean => {
		const found = prop(value, key);
		if (typeof found === "boolean") return found;
		throw new Error(`sign-in-policy: the module answered a policy without "${key}"`);
	};
	return {
		requireSecondFactor: flag("requireSecondFactor"),
		secondFactorPhishingResistantOnly: flag("secondFactorPhishingResistantOnly"),
		requireIdpMfaClaim: flag("requireIdpMfaClaim"),
		sessionMaxAgeMinutes: minutesOrNull(prop(value, "sessionMaxAgeMinutes")),
		sessionIdleMinutes: minutesOrNull(prop(value, "sessionIdleMinutes")),
	};
}

/** The activity entry's reason: the settings the change sent, by name and value. */
function describeChange(input: Record<string, unknown>): string {
	return Object.entries(input)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}=${value === null ? "default" : String(value)}`)
		.join(", ");
}

/**
 * Changes the addressed organization's second-factor and session-lifetime settings. Only the
 * settings sent change. Answers the policy now in force.
 */
export async function updateSignInPolicy(raw: SignInPolicyUpdateInput): Promise<ActionResult<SignInPolicyView>> {
	return defineAction({
		input: signInPolicyUpdateSchema,
		run: async ({ input }) => {
			const actor = await authorizeQuiet("manage_members", { type: "member" });
			const answer = await callSessionPolicyEndpoint("/alethia/sign-in-policy/update", {
				organizationId: actor.orgId,
				...input,
			});
			const view = readView(answer);
			recordActivity(actor, "edit", { type: "sign_in_policy", id: actor.orgId }, { reason: describeChange(input) });
			return view;
		},
	})(raw);
}
