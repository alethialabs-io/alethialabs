// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Registers the re-scan on push's `push` handler with the dispatcher (lib/git/webhooks/dispatch.ts),
// GIT-G12. The dispatcher keeps ONE handler per event; nothing else handles `push` today, so this is
// that handler. A second consumer of `push` must be combined here, not registered beside it — a second
// registerWebhookHandler("push", …) would replace this one. Importing this module registers it; the
// webhook route imports it, so the route's bundle holds the handler it dispatches to.

import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import { installationInstaller } from "@/lib/git/pr-loop/store";
import { registerWebhookHandler } from "@/lib/git/webhooks/dispatch";
import { handlePushEvent, type PushEventDeps } from "./push";
import { planAllowsRescan, queueRescan } from "./rescan";
import { findSourcesByRepository, hasOutstandingRescan, stampRepositoryPushed } from "./store";

/** The production collaborators of the `push` handler. */
const pushEventDeps: PushEventDeps = {
	findSources: findSourcesByRepository,
	planAllowsRescan,
	installedBy: installationInstaller,
	loopActor,
	hasOutstandingRescan,
	queueRescan,
	stampPushed: stampRepositoryPushed,
};

registerWebhookHandler("push", (ctx) => handlePushEvent(ctx, pushEventDeps));
