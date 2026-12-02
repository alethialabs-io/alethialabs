// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Registers the pull-request loop's webhook handler with the dispatcher (lib/git/webhooks/dispatch.ts).
// Importing this module registers it; the webhook route imports it, so the route's bundle holds the
// handler it dispatches to.

import { loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { handleSwitchPullRequestClosed } from "@/lib/git/sync/switch";
import { startMergeSync } from "@/lib/git/sync/sync";
import { registerWebhookHandler } from "@/lib/git/webhooks/dispatch";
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

registerWebhookHandler("pull_request", (ctx) => handlePullRequestEvent(ctx, pullRequestEventDeps));
