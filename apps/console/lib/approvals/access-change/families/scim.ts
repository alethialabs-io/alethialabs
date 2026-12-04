// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `scim`: what approving an agent's request for SCIM connections
// (EDN-E7, #6896) runs (#8659).
//
// A request carries ONE change, named by its `action`, in exactly the input the console's own write
// for it takes (lib/validations/scim.ts). Approving it runs that write — the server action in
// app/server/actions/scim.ts — as the approving person (`runWithActor`), so their
// `member:manage_members`, the instance's SCIM mount and every rule of the plugin are checked exactly
// as their own click would check them. A refusal is thrown with the console's sentence, and the
// engine records it as the request's outcome.
//
// ONLY THE CHANGES THAT MINT NO SECRET ARE HERE: revoking a credential and disconnecting a
// connection. Creating a connection and issuing (rotating) a credential each mint a token, and the
// access-change contract (lib/ai/mcp/identity/contract.ts, rule 3) puts that in a person's hands at
// the console or the CLI, which show it once. An approval could not: the engine records an apply's
// outcome and discards its result, so a token minted by an approval would be shown to nobody — a live
// credential with no holder, counting against the connection's two. Those two actions are therefore
// absent from this schema, and a recorded change naming one is refused as invalid.

import "server-only";
import { z } from "zod";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { runWithActor } from "@/lib/authz/actor-context";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { decommissionScimConnectionInput, revokeScimCredentialInput } from "@/lib/validations/scim";
import { type AccessChangeFamily, defineAccessChangeFamily } from "../family";

/** One SCIM change, by its action, in the input the console's write for it takes. */
export const scimChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("revoke_credential"), ...revokeScimCredentialInput.shape }),
	z.strictObject({ action: z.literal("decommission_connection"), ...decommissionScimConnectionInput.shape }),
]);

/** A SCIM change as a request records it. */
export type ScimChange = z.input<typeof scimChangeSchema>;

/**
 * Runs the console's write for `change`. Each arm is the server action the console page calls. The
 * actions are loaded here, when a change is applied, so the registry (which the MCP surface loads)
 * does not load the whole write path.
 */
async function writeOf(change: z.output<typeof scimChangeSchema>): Promise<ActionResult<unknown>> {
	const { decommissionScimConnection, revokeScimCredential } = await import("@/app/server/actions/scim");
	switch (change.action) {
		case "revoke_credential":
			return revokeScimCredential({ connectionId: change.connectionId, credentialId: change.credentialId });
		case "decommission_connection":
			return decommissionScimConnection({ connectionId: change.connectionId });
	}
}

/**
 * Runs `change` through the console's write as `actor`, and throws what the write refused: a
 * permission as the PDP's refusal, anything else as the setting's own sentence.
 */
async function applyScimChangeAs(actor: Actor, change: z.output<typeof scimChangeSchema>): Promise<void> {
	const result = await runWithActor(actor, () => writeOf(change));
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
			throw new Error(`scim change ${change.action} failed: ${error.kind}`);
	}
}

/** The registered family: approving a request runs the console's SCIM write as the approver. */
export const SCIM_FAMILY: AccessChangeFamily | null = defineAccessChangeFamily({
	feature: "scim",
	input: scimChangeSchema,
	apply: (actor, input) => applyScimChangeAs(actor, input),
});
