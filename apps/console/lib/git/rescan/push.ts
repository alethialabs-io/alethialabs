// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE `push` WEBHOOK EVENT, as a re-scan on push handles it (spec git-app-pr-loop.md §4.8, GIT-G12).
//
//   a push to a branch of a repository the dispatcher resolved (lib/git/webhooks/dispatch.ts)
//     → every source of a project reached through THAT repository row, whose project belongs to the
//       installation's org, follows that branch (its `ref`, or the default branch when it has none),
//       has opted in (`projects.rescan_on_push`), is git-managed and has synced once
//     → the push's head is not the commit it was last scanned at
//     → the org is not on the Hobby plan — whatever the column says
//     → no re-scan of that source is outstanding (one at a time; its end catches up with the head)
//     → a scan of that one commit is queued through `scanRepo`, as the loop's actor (the installer,
//       re-resolved into the org, lib/git/pr-loop/loop-actor.ts), keyed per commit (keys.ts)
//
// The payload is read for the ref and the head commit only. Which projects, which org and which
// repository come from rows the dispatcher resolved, never from the payload.

import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import type { WebhookContext } from "@/lib/git/webhooks/dispatch";
import { log } from "@/lib/observability/log";
import { COMMIT_SHA } from "./keys";
import type { RescanSource } from "./store";

/** The part of a push payload a re-scan reads. */
const pushEventSchema = z.object({
	ref: z.string(),
	after: z.string(),
	deleted: z.boolean().optional(),
});

/** The prefix of a branch ref. A tag push is not a re-scan. */
const BRANCH_REF = "refs/heads/";

/** The collaborators of {@link handlePushEvent}, replaceable in tests. */
export interface PushEventDeps {
	findSources: (repoRowId: string, orgId: string) => Promise<RescanSource[]>;
	planAllowsRescan: (orgId: string) => Promise<boolean>;
	installedBy: (gitInstallationId: string) => Promise<string | null>;
	loopActor: (installedBy: string, orgId: string) => Promise<Actor | null>;
	hasOutstandingRescan: (userId: string, source: RescanSource) => Promise<boolean>;
	queueRescan: (actor: Actor, source: RescanSource, sha: string) => Promise<void>;
	/** Records that the repository row was just pushed to, for the create page's "last pushed" order. */
	stampPushed: (repoRowId: string, at: Date) => Promise<void>;
}

/** True when a push of `branch` at `sha` asks for a re-scan of `source`, before the plan and debounce checks. */
export function pushRescans(source: RescanSource, branch: string, sha: string): boolean {
	return (
		source.rescanOnPush &&
		source.managementMode === "git" &&
		source.synced &&
		(source.ref ?? source.defaultBranch) === branch &&
		source.lastScannedSha !== sha
	);
}

/** Handles one verified `push` delivery: queues the re-scans it asks for. Never throws for one source. */
export async function handlePushEvent(ctx: WebhookContext, deps: PushEventDeps): Promise<void> {
	const repository = ctx.repository;
	if (!repository) return;
	const parsed = pushEventSchema.safeParse(ctx.delivery.payload);
	if (!parsed.success) return;
	const { ref, after, deleted } = parsed.data;
	// Any push, a tag or a branch deletion included, is a push: the picker's order says when the
	// repository last moved. A failed stamp costs the order, never the re-scan.
	try {
		await deps.stampPushed(repository.id, new Date());
	} catch (err) {
		log.warn("[rescan] recording the push time failed", { err });
	}
	if (deleted || !ref.startsWith(BRANCH_REF) || !COMMIT_SHA.test(after) || /^0+$/.test(after)) return;
	const branch = ref.slice(BRANCH_REF.length);
	const orgId = ctx.installation.orgId;

	const sources = (await deps.findSources(repository.id, orgId)).filter((s) => pushRescans(s, branch, after));
	if (sources.length === 0) return;
	if (!(await deps.planAllowsRescan(orgId))) return;
	const installer = await deps.installedBy(ctx.installation.gitInstallationId);
	const actor = installer ? await deps.loopActor(installer, orgId) : null;
	if (!actor) {
		log.warn("[rescan] the installation's installer no longer acts in the org; no re-scan", { orgId });
		return;
	}
	for (const source of sources) {
		try {
			if (await deps.hasOutstandingRescan(actor.userId, source)) continue;
			await deps.queueRescan(actor, source, after);
		} catch (err) {
			// A refused scan (the daily scan cap, the AI budget, a repository too large) costs this one
			// source its re-scan; the delivery and the other sources go on.
			log.warn("[rescan] queuing a re-scan failed", { err, sourceId: source.sourceId });
		}
	}
}
