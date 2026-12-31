// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Registers THE `push` handler with the dispatcher (lib/git/webhooks/dispatch.ts). The dispatcher keeps
// ONE handler per event — a second registerWebhookHandler("push", …) would silently replace this one —
// so every consumer of `push` is combined here, in a fixed order:
//   1. the re-scan on push (GIT-G12, ./push.ts);
//   2. ship on push (lib/delivery/ship-on-push.ts, a no-op until its lane fills it).
// Each consumer runs even when an earlier one threw; the delivery is then recorded `failed` with the
// first error, so a redelivery runs every consumer again. A new consumer is a file of its own, added to
// PUSH_CONSUMERS below — never a second registration. Importing this module registers it; the webhook
// route imports it, so the route's bundle holds the handler it dispatches to.

import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import { installationInstaller } from "@/lib/git/pr-loop/store";
import { shipOnPush } from "@/lib/delivery/ship-on-push";
import { registerWebhookHandler, type WebhookContext, type WebhookHandler } from "@/lib/git/webhooks/dispatch";
import { log } from "@/lib/observability/log";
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

/** Every consumer of `push`, in the order they run. */
export const PUSH_CONSUMERS: readonly WebhookHandler[] = [(ctx) => handlePushEvent(ctx, pushEventDeps), shipOnPush];

/**
 * Runs every consumer of one `push` delivery in order. Each runs even when an earlier one threw; the
 * first error is rethrown afterwards, so the delivery is recorded `failed` exactly as before, and any
 * later error is logged rather than lost.
 */
export async function handlePush(ctx: WebhookContext, consumers: readonly WebhookHandler[] = PUSH_CONSUMERS): Promise<void> {
	const errors: unknown[] = [];
	for (const consume of consumers) {
		try {
			await consume(ctx);
		} catch (error) {
			errors.push(error);
		}
	}
	for (const later of errors.slice(1)) {
		log.warn("[push] a later consumer also failed", { err: later });
	}
	if (errors.length > 0) throw errors[0];
}

registerWebhookHandler("push", (ctx) => handlePush(ctx));
