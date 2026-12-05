// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `sign_in_policy`: what approving an agent's request for the sign-in
// and session policy (EDN-E9, #6898) runs (#8661).
//
// A request carries the change in exactly the input the console's own write takes
// (lib/validations/sign-in-policy.ts, `signInPolicyUpdateSchema`: only the settings named change, a
// lifetime of null is the default, the bounds are the table's). Approving it asks the PDP what the
// console's settings form asks (`member:manage_members`) and runs the one write path —
// `updateSignInPolicyAs` in lib/sign-in-policy/write.ts — as the approving person, so the owner
// rule, the plan, the bounds and the owner's own factor are checked exactly as their own click
// would check them. A refusal is thrown with the console's sentence, and the engine records it as
// the request's outcome.

import "server-only";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeQuiet } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { type SignInPolicyUpdate, signInPolicyUpdateSchema } from "@/lib/validations/sign-in-policy";
import { type AccessChangeFamily, defineAccessChangeFamily } from "../family";

/**
 * Runs the change through the console's write as `actor`, behind the PDP check the console's
 * settings form makes, and throws what either refused. The write is loaded here, when a change is
 * applied, so the registry (which the MCP surface loads) does not load the whole write path. The PDP
 * check is a static import: a dynamic `import()` of lib/authz/guard reads as an org-entry resolver to
 * the sign-in policy census (tests/lib/sign-in-policy-coverage), and this resolves no scope.
 */
async function applySignInPolicyChangeAs(actor: Actor, input: SignInPolicyUpdate): Promise<void> {
	const { updateSignInPolicyAs } = await import("@/lib/sign-in-policy/write");
	await runWithActor(actor, async () => {
		const approver = await authorizeQuiet("manage_members", { type: "member" });
		await updateSignInPolicyAs(approver, input);
	});
}

/** The registered family: approving a request runs the console's sign-in policy write as the approver. */
export const SIGN_IN_POLICY_FAMILY: AccessChangeFamily | null = defineAccessChangeFamily({
	feature: "sign_in_policy",
	input: signInPolicyUpdateSchema,
	apply: (actor, input) => applySignInPolicyChangeAs(actor, input),
});
