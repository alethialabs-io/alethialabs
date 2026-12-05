// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE WRITE PATH for an organization's second-factor and session-lifetime policy (EDN-E9,
// #8661). The console's settings form (app/server/actions/sign-in-policy.ts), the CLI's `alethia
// sign-in-policy set` (app/api/cli/sign-in-policy) and the approval of an agent's change request
// (lib/approvals/access-change/families/sign-in-policy.ts) all call `updateSignInPolicyAs`, so the
// three cannot drift.
//
// It used to reach the session-policy module's Better Auth endpoint, which takes the caller from a
// session cookie: a CLI token or an approval could not call it. The module now also gives core a
// port (`SignInPolicyPort` in @alethia/enterprise-api, ee/src/session-policy/policy-write.ts) that
// takes the caller as data and applies the very same rules, so this calls the port with the
// actor's ids.
//
// What the CALLER does first, and this does not: the PDP check (`member:manage_members`, through
// `authorizeQuiet` in the action and the approval, `authorizeCli` in the CLI route) and the input
// schema (lib/validations/sign-in-policy.ts). The module then decides owners only, the bounds, the
// plan and the owner's own factor; a refusal is thrown as an `ActionRefusal` carrying its sentence
// (and, for a plan refusal, the capability; otherwise its code), which `defineAction` and the CLI
// route both turn into their answers. A change that changed something is recorded in the activity
// log; one that changed nothing records nothing.

import "server-only";
import type { SignInPolicyRefusal } from "@alethia/enterprise-api";
import { ActionRefusal } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeQuiet } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { getSignInPolicyPort } from "@/lib/enterprise";
import { SESSION_POLICY_UNAVAILABLE, type SignInPolicyView } from "@/lib/rpc/procedures/sign-in-policy";
import type { SignInPolicyUpdate } from "@/lib/validations/sign-in-policy";

/** What a change answers: the policy now in force, and whether this call changed it. */
export interface SignInPolicyWritten {
	policy: SignInPolicyView;
	changed: boolean;
}

/** The activity entry's reason: the settings the change sent, by name and value. */
function describeChange(input: SignInPolicyUpdate): string {
	return Object.entries(input)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}=${value === null ? "default" : String(value)}`)
		.join(", ");
}

/** The module's refusal as the console's: a plan refusal names its capability, the rest their code. */
function refusalOf(refusal: SignInPolicyRefusal): ActionRefusal {
	if (refusal.code === "ENTITLEMENT_REQUIRED") {
		return new ActionRefusal("entitlement", refusal.message, refusal.capability ?? "requireSecondFactor");
	}
	return new ActionRefusal("conflict", refusal.message, undefined, refusal.code);
}

/**
 * Changes the actor's organization's second-factor and session-lifetime settings as the actor,
 * after the caller's PDP check and input schema. Only the settings sent change.
 *
 * @param actor the caller, already through the PDP
 * @param input the change, already through `signInPolicyUpdateSchema`
 * @throws ActionRefusal what the module refused, or the plan refusal in a build without it
 */
export async function updateSignInPolicyAs(actor: Actor, input: SignInPolicyUpdate): Promise<SignInPolicyWritten> {
	const port = getSignInPolicyPort();
	if (!port) throw new ActionRefusal("entitlement", SESSION_POLICY_UNAVAILABLE, "requireSecondFactor");
	const result = await port.update({ organizationId: actor.orgId, userId: actor.userId, patch: input });
	if (!result.ok) throw refusalOf(result.refusal);
	if (result.value.changed) {
		recordActivity(actor, "edit", { type: "sign_in_policy", id: actor.orgId }, { reason: describeChange(input) });
	}
	return result.value;
}

/**
 * The approval's door to the write: asks the PDP what the console's settings form asks
 * (`member:manage_members`) for the actor in context, then writes as the actor it answers. The
 * access-change family runs it inside `runWithActor(approver, …)`.
 *
 * @throws ForbiddenError what the PDP refused
 * @throws ActionRefusal what the module refused
 */
export async function authorizeAndUpdateSignInPolicy(input: SignInPolicyUpdate): Promise<SignInPolicyWritten> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	return updateSignInPolicyAs(actor, input);
}
