// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use server";

// The console's release actions (CON-L14, #6927): download an environment's handover bundle, and
// release it; the same two for a runner Alethia deployed (#9932). What blocks a delete is a READ, so it is on the read router
// (lib/rpc/procedures/deletion.ts), not here.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { authorizeDeferred, currentActor } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	buildHandover,
	readReleaseSubject,
	ReleaseRefusedError,
	type ReleaseSubject,
	releaseEnvironment,
	releaseRef,
	releaseRefusal,
} from "@/lib/deletion/release";
import {
	buildRunnerHandover,
	readRunnerReleaseSubject,
	releaseRunner,
	type RunnerReleaseSubject,
	runnerReleaseRefusal,
} from "@/lib/deletion/runner-release";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";
import { sentence } from "@/i18n/sentences";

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
	if (!subject) throw new ActionRefusal("not-found", sentence("environmentNotFoundInProjectPeriod"));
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

// ── Release a runner (#9932) ─────────────────────────────────────────────────────────────────────

/** The runner a runner-release action is about. */
const runnerInput = z.object({ runnerId: z.string().uuid() });

/**
 * Reads the runner in the addressed organization FIRST (another organization's runner reads as not
 * found, before the PDP is asked about it), then authorizes `runner:release` for the console's
 * person. As for an environment, only a person's own session releases from here.
 */
async function releasableRunner(runnerId: string): Promise<{ actor: Actor; subject: RunnerReleaseSubject }> {
	const caller = await currentActor();
	// The service client, keyed on the runner AND the caller's org: the subject joins the cloud
	// account, which may be another member's connection.
	const subject = await readRunnerReleaseSubject(getServiceDb(), caller.orgId, runnerId);
	if (!subject) throw new ActionRefusal("not-found", sentence("runnerNotFoundInOrg"));
	const actor = await authorizeDeferred("release", { type: "runner", id: runnerId });
	if (actor.credential !== "session" || actor.ceiling) {
		throw new ForbiddenError("release", { type: "runner", id: runnerId }, "approval_required");
	}
	return { actor, subject };
}

/**
 * The handover bundle for a runner Alethia deployed: its tofu state and a README. The state can hold
 * secrets, so this needs `runner:release`, the same as the release, and is written to Activity.
 */
export async function downloadRunnerHandoverBundle(
	raw: z.input<typeof runnerInput>,
): Promise<ActionResult<HandoverDownload>> {
	return defineAction({
		input: runnerInput,
		run: async ({ input }) => {
			const { actor, subject } = await releasableRunner(input.runnerId);
			const refusal = runnerReleaseRefusal(subject);
			if (refusal) throw new ActionRefusal("conflict", refusal);
			const handover = await buildRunnerHandover(subject);
			recordActivity(actor, "download_handover", { type: "runner", id: subject.runnerId }, {
				resourceName: subject.runnerName,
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

/** A runner release: the runner, its typed name, the reason and the bundle's digest. */
const runnerReleaseInput = runnerInput.extend({
	confirmRef: z.string().min(1),
	reason: z.string().trim().min(1, "Say why you are releasing it.").max(500),
	bundleSha256: z.string().regex(/^[0-9a-f]{64}$/, "Download the handover bundle first."),
});

/**
 * Releases a runner Alethia deployed: Alethia stops managing its infrastructure and destroys nothing,
 * and it no longer blocks deleting the organization or disconnecting its cloud account. Needs
 * `runner:release`, the typed runner name, a reason, and the digest of the bundle downloaded in the
 * dialog.
 */
export async function releaseRunnerAction(
	raw: z.input<typeof runnerReleaseInput>,
): Promise<ActionResult<{ resources: number }>> {
	return defineAction({
		input: runnerReleaseInput,
		run: async ({ input }) => {
			const { actor, subject } = await releasableRunner(input.runnerId);
			if (input.confirmRef.trim() !== subject.runnerName) {
				throw new ActionRefusal("conflict", `Type ${subject.runnerName} to release it.`, undefined, "confirmation_mismatch");
			}
			try {
				return await getServiceDb().transaction((tx) =>
					releaseRunner(tx, actor, subject, { reason: input.reason, bundleSha256: input.bundleSha256, approvalId: null }),
				);
			} catch (err) {
				if (err instanceof ReleaseRefusedError) throw new ActionRefusal("conflict", err.message, undefined, err.code);
				throw err;
			}
		},
	})(raw);
}
