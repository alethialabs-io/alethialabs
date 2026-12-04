// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access-change family of `group_mapping`: what approving an agent's request for IdP group
// mappings (EDN-E6, #6895) runs (#8658).
//
// A request carries ONE change, named by its `action`, in exactly the input the console's own write
// for it takes (lib/validations/sso-group-mapping.ts). Approving it runs that write — the server action
// in app/server/actions/sso-group-mapping.ts — as the approving person (`runWithActor`), so their
// `member:manage_members`, the `groupMapping` entitlement, the installed identity group port and every
// rule of the setting are checked exactly as their own click would check them. A refusal is thrown
// with the console's sentence, and the engine records it as the request's outcome.

import "server-only";
import { z } from "zod";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { runWithActor } from "@/lib/authz/actor-context";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import {
	createClaimGroupSchema,
	createRoleMappingSchema,
	groupMappingIdSchema,
	groupMappingSettingsSchema,
	linkTeamSchema,
	renameClaimGroupSchema,
} from "@/lib/validations/sso-group-mapping";
import { type AccessChangeFamily, defineAccessChangeFamily } from "../family";

/** One group-mapping change, by its action, in the input the console's write for it takes. */
export const groupMappingChangeSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("set_source"), ...groupMappingSettingsSchema.shape }),
	z.object({ action: z.literal("create_claim_group"), ...createClaimGroupSchema.shape }),
	z.object({ action: z.literal("rename_claim_group"), ...renameClaimGroupSchema.shape }),
	z.object({ action: z.literal("delete_claim_group"), ...groupMappingIdSchema.shape }),
	z.object({ action: z.literal("add_role_mapping"), ...createRoleMappingSchema.shape }),
	z.object({ action: z.literal("link_team"), ...linkTeamSchema.shape }),
	z.object({ action: z.literal("delete_mapping"), ...groupMappingIdSchema.shape }),
	z.object({ action: z.literal("reconcile") }),
]);

/** A group-mapping change as a request records it. */
export type GroupMappingChange = z.input<typeof groupMappingChangeSchema>;

/**
 * Runs the console's write for `change`. Each arm is the server action the console page calls. The
 * actions are loaded here, when a change is applied, so the registry (which the MCP surface loads)
 * does not load the whole write path.
 */
async function writeOf(change: z.output<typeof groupMappingChangeSchema>): Promise<ActionResult<unknown>> {
	const {
		createClaimGroup,
		createRoleMapping,
		deleteClaimGroup,
		deleteGroupMapping,
		linkTeamToGroup,
		reconcileGroupMappingsNow,
		renameClaimGroup,
		updateGroupMappingSettings,
	} = await import("@/app/server/actions/sso-group-mapping");
	switch (change.action) {
		case "set_source":
			return updateGroupMappingSettings({ groupSource: change.groupSource, groupClaim: change.groupClaim });
		case "create_claim_group":
			return createClaimGroup({ ssoProviderId: change.ssoProviderId, claimValue: change.claimValue, label: change.label });
		case "rename_claim_group":
			return renameClaimGroup({ id: change.id, label: change.label });
		case "delete_claim_group":
			return deleteClaimGroup({ id: change.id });
		case "add_role_mapping":
			return createRoleMapping({ source: change.source, role: change.role });
		case "link_team":
			return linkTeamToGroup({ teamId: change.teamId, source: change.source, confirmRemovals: change.confirmRemovals });
		case "delete_mapping":
			return deleteGroupMapping({ id: change.id });
		case "reconcile":
			return reconcileGroupMappingsNow();
	}
}

/**
 * Runs `change` through the console's write as `actor`, and throws what the write refused: a
 * permission as the PDP's refusal, anything else as the setting's own sentence.
 */
async function applyGroupMappingChangeAs(
	actor: Actor,
	change: z.output<typeof groupMappingChangeSchema>,
): Promise<void> {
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
			throw new Error(`group mapping change ${change.action} failed: ${error.kind}`);
	}
}

/** The registered family: approving a request runs the console's group-mapping write as the approver. */
export const GROUP_MAPPING_FAMILY: AccessChangeFamily | null = defineAccessChangeFamily({
	feature: "group_mapping",
	input: groupMappingChangeSchema,
	apply: (actor, input) => applyGroupMappingChangeAs(actor, input),
});
