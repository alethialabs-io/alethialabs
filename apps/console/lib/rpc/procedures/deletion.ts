// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// What blocks a delete (CON-L14, #6927): the read every delete dialog opens on, before the typed name
// and the Delete button are enabled. It is `listDeleteBlockers` (lib/deletion/list.ts) — the same
// function the delete actions ask again on confirm — behind the READ permission on the thing being
// deleted, so a viewer sees what blocks a delete without being able to resolve any of it.
//
// It also answers, per project that holds a blocker and per runner that blocks, whether the reader
// may destroy or release there: the dialog offers only what the person can do, and says why it offers nothing else
// (canvas, "Release permission states"). The PDP decides; the dialog renders.
//
// The organization and the cloud account are the ACTOR's organization's, never the client's: a
// client names a project, an environment or an identity, and each is bound to the addressed org
// before anything is read.

import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { authorizeRead, currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import { listDeleteBlockers } from "@/lib/deletion/list";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";
import { query } from "@/lib/rpc/base";

/** What the dialog asks about: one of the four deletes that open on a blocker list. */
export const deleteBlockersInput = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("project"), projectId: z.uuid() }),
	z.object({ kind: z.literal("environment"), projectId: z.uuid(), environmentId: z.uuid() }),
	z.object({ kind: z.literal("organization") }),
	z.object({ kind: z.literal("cloud_account"), cloudIdentityId: z.uuid() }),
]);

/** What the reader may do about the blockers of one project. */
export interface BlockerPermissions {
	destroy: boolean;
	release: boolean;
}

/** The answer: the subject the list is about, its blockers, and what the reader may do per project. */
export interface DeleteBlockersView {
	/** The project, organization or cloud account the list is about. */
	subjectId: string;
	blockers: DeleteBlocker[];
	/** Keyed by project id, for every project that holds an environment blocker. */
	may: Record<string, BlockerPermissions>;
	/** Keyed by runner id, for every runner that blocks (#9932): whether the reader may destroy or release it. */
	runnerMay: Record<string, BlockerPermissions>;
}

/** Whether `actor` may destroy and release in each project that holds one of `blockers`. */
async function permissionsFor(actor: Actor, blockers: readonly DeleteBlocker[]): Promise<Record<string, BlockerPermissions>> {
	const projectIds = [...new Set(blockers.flatMap((b) => (b.kind === "environment" ? [b.projectId] : [])))];
	const pdp = getPdp();
	const entries = await Promise.all(
		projectIds.map(async (id): Promise<[string, BlockerPermissions]> => {
			const [destroy, release] = await Promise.all([
				pdp.can(actor, "destroy", { type: "project", id }),
				pdp.can(actor, "release", { type: "project", id }),
			]);
			return [id, { destroy: destroy.allowed, release: release.allowed }];
		}),
	);
	return Object.fromEntries(entries);
}

/** Whether `actor` may destroy and release each runner among `blockers`. */
async function runnerPermissionsFor(
	actor: Actor,
	blockers: readonly DeleteBlocker[],
): Promise<Record<string, BlockerPermissions>> {
	const runnerIds = blockers.flatMap((b) => (b.kind === "runner" ? [b.runnerId] : []));
	const pdp = getPdp();
	const entries = await Promise.all(
		runnerIds.map(async (id): Promise<[string, BlockerPermissions]> => {
			const [destroy, release] = await Promise.all([
				pdp.can(actor, "destroy", { type: "runner", id }),
				pdp.can(actor, "release", { type: "runner", id }),
			]);
			return [id, { destroy: destroy.allowed, release: release.allowed }];
		}),
	);
	return Object.fromEntries(entries);
}

/** The view of `blockers` about `subjectId`, with what `actor` may do about each. */
async function viewOf(actor: Actor, subjectId: string, blockers: DeleteBlocker[]): Promise<DeleteBlockersView> {
	const [may, runnerMay] = await Promise.all([permissionsFor(actor, blockers), runnerPermissionsFor(actor, blockers)]);
	return { subjectId, blockers, may, runnerMay };
}

/** Authorizes the read for `input`'s target and lists its blockers through a client of the right reach. */
export async function readDeleteBlockers(input: z.output<typeof deleteBlockersInput>): Promise<DeleteBlockersView> {
	switch (input.kind) {
		case "project":
		case "environment": {
			// Bound to the addressed organization BEFORE the PDP, as the deletes themselves are; then an
			// owner-scoped transaction, so RLS is the second wall.
			await assertProjectInActorOrg(await currentActor(), input.projectId);
			const actor = await authorizeRead("view", { type: "project", id: input.projectId });
			const blockers = await withActorScope(actor, (tx) =>
				listDeleteBlockers(
					tx,
					input.kind === "project"
						? { kind: "project", projectId: input.projectId }
						: { kind: "environment", projectId: input.projectId, environmentId: input.environmentId },
				),
			);
			return viewOf(actor, input.projectId, blockers);
		}
		case "organization": {
			const actor = await currentActor();
			if (actor.orgId === actor.userId) {
				throw new ActionRefusal("not-found", "The personal workspace can't be deleted.");
			}
			await authorizeRead("view", { type: "org", id: actor.orgId });
			// The service client, because a blocker may sit in another member's project; keyed on this
			// org's id alone.
			const blockers = await listDeleteBlockers(getServiceDb(), { kind: "organization", orgId: actor.orgId });
			return viewOf(actor, actor.orgId, blockers);
		}
		case "cloud_account": {
			const actor = await authorizeRead("view", { type: "cloud_identity", id: input.cloudIdentityId });
			const blockers = await listDeleteBlockers(getServiceDb(), {
				kind: "cloud_account",
				orgId: actor.orgId,
				cloudIdentityId: input.cloudIdentityId,
			});
			return viewOf(actor, input.cloudIdentityId, blockers);
		}
		default: {
			const unhandled: never = input;
			return unhandled;
		}
	}
}

/** The deletion reads. */
export const deletionRouter = {
	/** Everything that blocks one delete, and what the reader may do about each (#6927). */
	blockers: query.input(deleteBlockersInput).handler(({ input }) => readDeleteBlockers(input)),
};
