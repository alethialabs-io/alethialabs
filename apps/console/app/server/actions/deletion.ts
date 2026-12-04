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
import { recordActivity } from "@/lib/authz/activity";
import { authorizeDeferred, authorizeRead, currentActor } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import { type DeleteTarget, listDeleteBlockers } from "@/lib/deletion/list";
import {
	buildHandover,
	readReleaseSubject,
	ReleaseRefusedError,
	type ReleaseSubject,
	releaseEnvironment,
	releaseRef,
	releaseRefusal,
} from "@/lib/deletion/release";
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

// ── Release (#6927) ──────────────────────────────────────────────────────────────────────────────

/** The environment a release action is about. */
const environmentInput = z.object({ projectId: z.string().uuid(), environmentId: z.string().uuid() });

/**
 * Authorizes `project:release` on the project for the console's person, bound to the addressed
 * organization first, and reads the environment. Only a person's own session releases from here: an
 * agent's release is held for approval on its own path, never run by a console action.
 */
async function releasable(projectId: string, environmentId: string): Promise<{ actor: Actor; subject: ReleaseSubject }> {
	await assertProjectInActorOrg(await currentActor(), projectId);
	const actor = await authorizeDeferred("release", { type: "project", id: projectId });
	if (actor.credential !== "session" || actor.ceiling) {
		// An agent's release is never run from here: it asks on its own path and waits for approval.
		throw new ForbiddenError("release", { type: "project", id: projectId }, "approval_required");
	}
	// The service client, keyed on both ids: the subject joins the cloud account, which may be
	// another member's connection.
	const subject = await readReleaseSubject(getServiceDb(), projectId, environmentId);
	if (!subject) throw new ActionRefusal("not-found", "Environment not found for this project.");
	return { actor, subject };
}

/** What the release dialog downloads: the bundle's bytes (base64), its name and digest. */
export interface HandoverDownload {
	fileName: string;
	base64: string;
	sha256: string;
	resources: number;
	sizeBytes: number;
}

/**
 * The handover bundle for an environment: its state, the module source, the lock file and a README.
 * The state can hold secrets, so this needs `project:release`, the same as the release, and is
 * written to the Activity log. A RELEASED environment's bundle stays downloadable.
 */
export async function downloadHandoverBundle(
	raw: z.input<typeof environmentInput>,
): Promise<ActionResult<HandoverDownload>> {
	return defineAction({
		input: environmentInput,
		run: async ({ input }) => {
			const { actor, subject } = await releasable(input.projectId, input.environmentId);
			if (subject.status !== "RELEASED") {
				const refusal = releaseRefusal(subject);
				if (refusal) throw new ActionRefusal("conflict", refusal);
			}
			const handover = await buildHandover(subject);
			recordActivity(actor, "download_handover", { type: "project", id: subject.projectId }, {
				resourceName: releaseRef(subject),
			});
			return {
				fileName: handover.fileName,
				base64: Buffer.from(handover.bundle.bytes).toString("base64"),
				sha256: handover.bundle.sha256,
				resources: handover.resources,
				sizeBytes: handover.bundle.bytes.length,
			};
		},
	})(raw);
}

/** A release: the environment, the typed `project/environment`, the reason and the bundle's digest. */
const releaseInput = environmentInput.extend({
	confirmRef: z.string().min(1),
	reason: z.string().trim().min(1, "Say why you are releasing it.").max(500),
	bundleSha256: z.string().regex(/^[0-9a-f]{64}$/, "Download the handover bundle first."),
});

/**
 * Releases an environment: Alethia stops managing it and destroys nothing. Needs `project:release`,
 * the typed `project/environment`, a reason, and the digest of the bundle downloaded in the dialog.
 */
export async function releaseEnvironmentAction(
	raw: z.input<typeof releaseInput>,
): Promise<ActionResult<{ resources: number }>> {
	return defineAction({
		input: releaseInput,
		run: async ({ input }) => {
			const { actor, subject } = await releasable(input.projectId, input.environmentId);
			if (input.confirmRef.trim() !== releaseRef(subject)) {
				throw new ActionRefusal("conflict", `Type ${releaseRef(subject)} to release it.`, undefined, "confirmation_mismatch");
			}
			try {
				return await getServiceDb().transaction((tx) =>
					releaseEnvironment(
						tx,
						actor,
						subject,
						{ reason: input.reason, bundleSha256: input.bundleSha256, approvalId: null },
						actor.userId,
					),
				);
			} catch (err) {
				if (err instanceof ReleaseRefusedError) throw new ActionRefusal("conflict", err.message, undefined, err.code);
				throw err;
			}
		},
	})(raw);
}
