// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Registers THE `pull_request` handler with the dispatcher (lib/git/webhooks/dispatch.ts). The
// dispatcher keeps ONE handler per event — a second registerWebhookHandler("pull_request", …) would
// silently replace this one — so every consumer of `pull_request` is combined here, in a fixed order:
//   1. the pull-request loop (GIT-G5, ./pull-request-event.ts);
//   2. previews (lib/previews/on-pull-request.ts, a no-op until its lane fills it).
// Each consumer runs even when an earlier one threw; the delivery is then recorded `failed` with the
// first error, so a redelivery runs every consumer again. A new consumer is a file of its own, added to
// PULL_REQUEST_CONSUMERS below — never a second registration. Importing this module registers it; the
// webhook route imports it, so the route's bundle holds the handler it dispatches to.

import { loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { handleSwitchPullRequestClosed } from "@/lib/git/sync/switch";
import { startMergeSync } from "@/lib/git/sync/sync";
import { registerWebhookHandler, type WebhookContext, type WebhookHandler } from "@/lib/git/webhooks/dispatch";
import { log } from "@/lib/observability/log";
import { previewOnPullRequest } from "@/lib/previews/on-pull-request";
import { enqueueDesignFilePlan } from "./design-file-job";
import { loopActor } from "./loop-actor";
import { checkHostFor, handlePullRequestEvent, type PullRequestEventDeps } from "./pull-request-event";
import {
	findManagedProject,
	installationInstaller,
	recordCheckRun,
	supersedeOtherHeads,
	upsertPullRequest,
} from "./store";

/** The production collaborators of the `pull_request` handler. */
const pullRequestEventDeps: PullRequestEventDeps = {
	findManagedProject,
	upsertPullRequest,
	supersedeOtherHeads,
	recordCheckRun,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => checkHostFor(app, repo),
	loopActor,
	installedBy: installationInstaller,
	enqueueDesignFilePlan,
	onMerged: async (pullRequestId) => {
		await startMergeSync(pullRequestId);
	},
	onSwitchPullRequestClosed: (facts, orgId) => handleSwitchPullRequestClosed(facts, orgId),
};

/** Every consumer of `pull_request`, in the order they run. */
export const PULL_REQUEST_CONSUMERS: readonly WebhookHandler[] = [
	(ctx) => handlePullRequestEvent(ctx, pullRequestEventDeps),
	previewOnPullRequest,
];

/**
 * Runs every consumer of one `pull_request` delivery in order. Each runs even when an earlier one threw;
 * the first error is rethrown afterwards, so the delivery is recorded `failed` exactly as before, and
 * any later error is logged rather than lost.
 */
export async function handlePullRequest(
	ctx: WebhookContext,
	consumers: readonly WebhookHandler[] = PULL_REQUEST_CONSUMERS,
): Promise<void> {
	const errors: unknown[] = [];
	for (const consume of consumers) {
		try {
			await consume(ctx);
		} catch (error) {
			errors.push(error);
		}
	}
	for (const later of errors.slice(1)) {
		log.warn("[pull_request] a later consumer also failed", { err: later });
	}
	if (errors.length > 0) throw errors[0];
}

registerWebhookHandler("pull_request", (ctx) => handlePullRequest(ctx));
