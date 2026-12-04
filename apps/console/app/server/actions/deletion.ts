// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use server";

// The console's read of what blocks a delete (CON-L14, #6927): the list every delete dialog opens on
// before the typed name and the Delete button are enabled. It is `listDeleteBlockers`
// (lib/deletion/list.ts) — the same function the delete actions ask again on confirm — behind the
// read permission on the thing being deleted, so a viewer sees what blocks a delete without being
// able to resolve any of it.
//
// The organization and the cloud account are taken from the ACTOR's organization, never from the
// client: a client names a project, an environment or an identity, and each is checked against the
// addressed organization before anything is read.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { authorizeRead, currentActor } from "@/lib/authz/guard";
import { getServiceDb, withActorScope } from "@/lib/db";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import { type DeleteTarget, listDeleteBlockers } from "@/lib/deletion/list";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";

/** What the dialog asks about: one of the four deletes that open on a blocker list. */
const listDeleteBlockersInput = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("project"), projectId: z.string().uuid() }),
	z.object({ kind: z.literal("environment"), projectId: z.string().uuid(), environmentId: z.string().uuid() }),
	z.object({ kind: z.literal("organization") }),
	z.object({ kind: z.literal("cloud_account"), cloudIdentityId: z.string().uuid() }),
]);

/**
 * Everything that blocks the delete the dialog is about to offer, in a stable order. Empty means the
 * typed confirmation may be enabled; the delete itself still asks again on confirm.
 */
export async function listDeleteBlockersAction(
	raw: z.input<typeof listDeleteBlockersInput>,
): Promise<ActionResult<{ blockers: DeleteBlocker[] }>> {
	return defineAction({
		input: listDeleteBlockersInput,
		run: async ({ input }) => ({ blockers: await blockersFor(input) }),
	})(raw);
}

/** Authorizes the read for `input`'s target, then lists its blockers through a client of the right reach. */
async function blockersFor(input: z.output<typeof listDeleteBlockersInput>): Promise<DeleteBlocker[]> {
	switch (input.kind) {
		case "project":
		case "environment": {
			// Bound to the addressed organization BEFORE the PDP (lib/promotions/org-binding.ts), as the
			// deletes themselves are; then an owner-scoped transaction, so RLS is the second wall.
			await assertProjectInActorOrg(await currentActor(), input.projectId);
			const actor = await authorizeRead("view", { type: "project", id: input.projectId });
			const target: DeleteTarget =
				input.kind === "project"
					? { kind: "project", projectId: input.projectId }
					: { kind: "environment", projectId: input.projectId, environmentId: input.environmentId };
			return withActorScope(actor, (tx) => listDeleteBlockers(tx, target));
		}
		case "organization": {
			const actor = await currentActor();
			if (actor.orgId === actor.userId) {
				throw new ActionRefusal("not-found", "The personal workspace can't be deleted.");
			}
			await authorizeRead("view", { type: "org", id: actor.orgId });
			// The service client, because a blocker may sit in another member's project; the list is
			// keyed on this org's id alone.
			return listDeleteBlockers(getServiceDb(), { kind: "organization", orgId: actor.orgId });
		}
		case "cloud_account": {
			const actor = await authorizeRead("view", { type: "cloud_identity", id: input.cloudIdentityId });
			return listDeleteBlockers(getServiceDb(), {
				kind: "cloud_account",
				orgId: actor.orgId,
				cloudIdentityId: input.cloudIdentityId,
			});
		}
		default: {
			const unhandled: never = input;
			return unhandled;
		}
	}
}
