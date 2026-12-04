// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `sso_policy`: what approving an agent's request for the enforced SSO
// switch (EDN-E5, #6894) runs (#8657).
//
// A request carries the switch in exactly the input the console's own write takes
// (lib/validations/sso-enforcement.ts: `enforced`, and `ownerEmailCodeBypass`, which is always on).
// Approving it runs that write — `setSsoEnforcement` in app/server/actions/sso-enforcement.ts — as the
// approving person (`runWithActor`), so the owner rule, the `enforcedSso` entitlement, the
// verified-provider rule and the email-code rule are checked exactly as their own click would check
// them. A refusal is thrown with the console's sentence, and the engine records it as the request's
// outcome.

import "server-only";
import { ActionRefusal } from "@/lib/actions/result";
import { runWithActor } from "@/lib/authz/actor-context";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { type SsoEnforcementInput, ssoEnforcementSchema } from "@/lib/validations/sso-enforcement";
import { type AccessChangeFamily, defineAccessChangeFamily } from "../family";

/**
 * Runs the switch through the console's write as `actor`, and throws what the write refused: a
 * permission as the PDP's refusal, anything else as the setting's own sentence. The action is loaded
 * here, when a change is applied, so the registry (which the MCP surface loads) does not load the
 * whole write path.
 */
async function applySsoPolicyChangeAs(actor: Actor, input: SsoEnforcementInput): Promise<void> {
	const { setSsoEnforcement } = await import("@/app/server/actions/sso-enforcement");
	const result = await runWithActor(actor, () => setSsoEnforcement(input));
	if (result.ok) return;
	const error = result.error;
	switch (error.kind) {
		case "forbidden":
			throw new ForbiddenError("manage_members", { type: "member" }, error.message);
		case "entitlement":
			throw new ActionRefusal("entitlement", error.message, error.feature);
		case "not-found":
		case "conflict":
			throw new ActionRefusal(error.kind, error.message, undefined, error.code);
		case "validation":
			throw new ActionRefusal("conflict", error.message);
		case "unauthenticated":
			throw new ActionRefusal("conflict", "Sign in again to approve this change.");
		default:
			throw new Error(`sso policy change failed: ${error.kind}`);
	}
}

/** The registered family: approving a request runs the console's enforced-SSO switch as the approver. */
export const SSO_POLICY_FAMILY: AccessChangeFamily | null = defineAccessChangeFamily({
	feature: "sso_policy",
	input: ssoEnforcementSchema,
	apply: (actor, input) => applySsoPolicyChangeAs(actor, input),
});
