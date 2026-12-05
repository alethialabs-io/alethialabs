// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `audit_stream`: what approving an agent's request for audit-stream
// destinations (EDN-E8, #6897) runs (#8660).
//
// A request carries ONE change, named by its `action`, in exactly the input the console's own write
// for it takes (lib/validations/audit-stream.ts). Approving it runs that write — the server action in
// app/server/actions/audit-stream.ts, which asks the PDP for `member:manage_members` and calls the one
// write path lib/audit-stream/destinations.ts — as the approving person (`runWithActor`), so their
// permission, the `auditStream` entitlement, the destination limit and the address check are checked
// exactly as their own click would check them. A refusal is thrown with the console's sentence, and
// the engine records it as the request's outcome.
//
// NO CHANGE HERE CARRIES A SECRET. The access-change contract (lib/ai/mcp/identity/contract.ts,
// rule 3) keeps every secret on the person's side of the agent boundary, so:
//
//   - the only destination an approval can CREATE is S3, which assumes an IAM role and stores no
//     secret. A webhook, Splunk HEC or Datadog destination needs one, and a person creates it in the
//     console or with `alethia audit-stream create`;
//   - an edit never carries a secret (the stored one is kept), and never changes a Splunk HEC
//     destination's settings: Splunk receives its stored token on every request, at the URL in those
//     settings, so an edit an agent wrote could send the token somewhere new. A webhook's signing key
//     is never sent, and a Datadog site is one of Datadog's own hosts, so those settings may change.
//
// The change's schema, `auditStreamChangeSchema`, lives in lib/validations/cli-audit-stream.ts beside
// the wire, so the MCP tool can check a change against it without loading this server-only module.
// Every object in it is STRICT: a key it does not name (a `secret` an agent tried to hand over) is
// refused, not silently dropped.

import "server-only";
import type { z } from "zod";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { runWithActor } from "@/lib/authz/actor-context";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { auditStreamChangeSchema } from "@/lib/validations/cli-audit-stream";
import { type AccessChangeFamily, defineAccessChangeFamily } from "../family";

/**
 * Runs the console's write for `change`. Each arm is the server action the console page calls. The
 * actions are loaded here, when a change is applied, so the registry (which the MCP surface loads)
 * does not load the whole write path.
 */
async function writeOf(
	change: z.output<typeof auditStreamChangeSchema>,
): Promise<ActionResult<AuditStreamDestinationView | { id: string }>> {
	const actions = await import("@/app/server/actions/audit-stream");
	switch (change.action) {
		case "create_s3":
			return actions.createAuditStreamDestination({ name: change.name, config: change.config });
		case "update":
			return actions.updateAuditStreamDestination({
				id: change.id,
				...(change.name === undefined ? {} : { name: change.name }),
				...(change.config === undefined ? {} : { config: change.config }),
			});
		case "revalidate":
			return actions.revalidateAuditStreamDestination({ id: change.id });
		case "set_enabled":
			return actions.setAuditStreamDestinationEnabled({ id: change.id, enabled: change.enabled });
		case "delete":
			return actions.deleteAuditStreamDestination({ id: change.id });
	}
}

/**
 * Runs `change` through the console's write as `actor`, and throws what the write refused: a
 * permission as the PDP's refusal, anything else as the setting's own sentence.
 */
async function applyAuditStreamChangeAs(actor: Actor, change: z.output<typeof auditStreamChangeSchema>): Promise<void> {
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
			throw new Error(`audit-stream change ${change.action} failed: ${error.kind}`);
	}
}

/** The registered family: approving a request runs the console's audit-stream write as the approver. */
export const AUDIT_STREAM_FAMILY: AccessChangeFamily | null = defineAccessChangeFamily({
	feature: "audit_stream",
	input: auditStreamChangeSchema,
	apply: (actor, input) => applyAuditStreamChangeAs(actor, input),
});
