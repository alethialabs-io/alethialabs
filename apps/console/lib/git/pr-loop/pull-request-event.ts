// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `pull_request` webhook event, as the loop handles it (spec git-app-pr-loop.md §4.4, §4.6, GIT-G5).
//
//   opened · reopened · synchronize · edited (base changed)
//     → the row is brought to the new head; plans of older heads are superseded;
//     → a FORK head: the check concludes `neutral`, no job is queued, no token leaves the console;
//     → the head deletes the design file: `neutral`, nothing planned, nothing removed;
//     → the head leaves the design file as the base has it: nothing to plan, no check;
//     → otherwise: the check goes `in_progress` and a DESIGN_FILE job plans the file at the head.
//   closed → the row records closed or merged (and who merged it). Nothing is planned; a merge starts
//            the sync of the merged design (GIT-G6, lib/git/sync/sync.ts).
//
// The handler acts only on what the dispatcher resolved: `ctx.repository` is a live repository of the
// installation the verified delivery names, and the project is found through that repository row. The
// payload is read for the pull request's own facts (number, head, base, author) and nothing else; the
// repository ids in it decide only whether the head is a fork.
//
// Everything that talks to GitHub or the database is a dependency, so the test drives the whole flow
// against a fake GitHub API and a recording store.

import { z } from "zod";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import type { FetchLike } from "@/lib/git/github-app/api";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { WebhookContext } from "@/lib/git/webhooks/dispatch";
import { log } from "@/lib/observability/log";
import { enqueueDesignFilePlan, valuesFilePaths, valuesFileRepoPath } from "./design-file-job";
import { githubLoopHost, type PullRequestLoopHost } from "./github-host";
import { loopActor } from "./loop-actor";
import { openedViaForHeadRef, parseAgentMarker } from "./opened-via";
import {
	findManagedProject,
	type PullRequestFacts,
	recordCheckRun,
	supersedeOtherHeads,
	upsertPullRequest,
} from "./store";
import { CHECK_NAME, type CheckSummaryInput, renderCheckOutput } from "./summary";

const userSchema = z.object({ id: z.number().int().positive(), login: z.string() });
const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

const pullRequestEventSchema = z.object({
	action: z.string(),
	pull_request: z.object({
		number: z.number().int().positive(),
		state: z.enum(["open", "closed"]),
		merged: z.boolean().nullish(),
		merged_at: z.string().nullish(),
		merge_commit_sha: sha.nullish(),
		user: userSchema.nullish(),
		merged_by: userSchema.nullish(),
		// Read only for the ADVISORY agent marker (opened-via.ts); never planned, never trusted.
		body: z.string().nullish(),
		head: z.object({ sha, ref: z.string(), repo: z.object({ id: z.number().int().positive() }).nullish() }),
		base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int().positive() }) }),
	}),
});

/** The actions that put a new head (or a new base) in front of the loop. */
const PLAN_ACTIONS: ReadonlySet<string> = new Set(["opened", "reopened", "synchronize", "edited"]);

/** The collaborators of {@link handlePullRequestEvent}, replaceable in tests. */
export interface PullRequestEventDeps {
	findManagedProject: typeof findManagedProject;
	upsertPullRequest: typeof upsertPullRequest;
	supersedeOtherHeads: typeof supersedeOtherHeads;
	recordCheckRun: typeof recordCheckRun;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	/** A check-scoped host for one repository, or null when no token could be minted. */
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<PullRequestLoopHost | null>;
	loopActor: typeof loopActor;
	installedBy: (gitInstallationId: string) => Promise<string | null>;
	enqueueDesignFilePlan: typeof enqueueDesignFilePlan;
	/** Starts the sync of a pull request row just recorded `merged` (GIT-G6, lib/git/sync/sync.ts). */
	onMerged?: (pullRequestId: string) => Promise<void>;
	/** A pull request closed into a branch no git-managed project reads: a switch's proposal, maybe (lib/git/sync/switch.ts). */
	onSwitchPullRequestClosed?: (facts: PullRequestFacts, orgId: string) => Promise<void>;
}

/** A check-scoped host minted for `repo`, or null (and logged) when the mint was refused. */
export async function checkHostFor(
	app: GitHubAppCredentials,
	repo: GitRepoRef,
	fetchImpl?: FetchLike,
): Promise<PullRequestLoopHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "check" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[pr-loop] minting a check token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubLoopHost(app.apiBaseUrl, minted.value.token, fetchImpl);
}

/** Sets the loop's check on `headSha` from an allow-listed summary; returns the check id, or null. */
export async function reportCheck(
	host: PullRequestLoopHost,
	repo: GitRepoRef,
	headSha: string,
	checkId: string | null,
	externalId: string,
	input: CheckSummaryInput,
): Promise<string | null> {
	const out = renderCheckOutput(input);
	const res = await host.setCheck({
		repo,
		headSha,
		name: CHECK_NAME,
		state: out.conclusion === null ? { status: "in_progress" } : { status: "completed", conclusion: out.conclusion },
		title: out.title,
		summary: out.summary,
		externalId,
		...(checkId ? { checkId } : {}),
	});
	if (!res.ok) {
		log.warn("[pr-loop] setting the check failed", { reason: res.reason, repository: repo.repositoryId });
		return null;
	}
	return res.value.checkId;
}

/**
 * Handles one `pull_request` delivery the dispatcher resolved. Throws only when the delivery should be
 * recorded `failed` (GitHub can then redeliver it): reading the design file failed for a reason other
 * than its absence.
 */
export async function handlePullRequestEvent(ctx: WebhookContext, deps: PullRequestEventDeps): Promise<void> {
	if (!ctx.repository) return;
	const parsed = pullRequestEventSchema.safeParse(ctx.delivery.payload);
	if (!parsed.success) return;
	const { action, pull_request: pr } = parsed.data;
	if (action !== "closed" && !PLAN_ACTIONS.has(action)) return;

	const baseRepoId = String(pr.base.repo.id);
	const isFork = !pr.head.repo || String(pr.head.repo.id) !== baseRepoId || baseRepoId !== ctx.repository.providerRepoId;
	const merged = action === "closed" && pr.merged === true;
	const facts: PullRequestFacts = {
		repoRowId: ctx.repository.id,
		number: pr.number,
		headSha: pr.head.sha,
		headRef: pr.head.ref,
		baseRef: pr.base.ref,
		state: action === "closed" ? (merged ? "merged" : "closed") : "open",
		isFork,
		authorId: pr.user ? String(pr.user.id) : null,
		authorLogin: pr.user?.login ?? null,
		mergedById: pr.merged_by ? String(pr.merged_by.id) : null,
		mergedByLogin: pr.merged_by?.login ?? null,
		mergeCommitSha: pr.merge_commit_sha ?? null,
		mergedAt: merged && pr.merged_at ? new Date(pr.merged_at) : null,
		// The webhook's own attribution: `rescan` or `push` from the head branch, nothing for Alethia's own
		// change and proposal branches (their writer records how they were opened, and for whom).
		origin: { openedVia: openedViaForHeadRef(pr.head.ref), openedForUserId: null },
		// A marker in the body is ADVISORY: anyone who can edit the body can write it.
		agentHint: parseAgentMarker(pr.body),
	};
	// A merged row must say when and by which commit (the table's CHECK); without both it is closed.
	if (facts.state === "merged" && (facts.mergedAt === null || facts.mergeCommitSha === null)) facts.state = "closed";

	const project = await deps.findManagedProject(ctx.repository.id, pr.base.ref);
	if (!project) {
		// No git-managed project reads this branch: it may be the proposal of a ui → git switch (#8485).
		if (action === "closed" && deps.onSwitchPullRequestClosed) await deps.onSwitchPullRequestClosed(facts, ctx.installation.orgId);
		return;
	}
	// A project in another org than the installation's is never this delivery's to touch.
	if (project.orgId !== ctx.installation.orgId) return;
	const row = await deps.upsertPullRequest(facts);
	if (action === "closed") {
		if (facts.state === "merged" && deps.onMerged) await deps.onMerged(row.id);
		return;
	}
	await deps.supersedeOtherHeads(row.id, pr.head.sha);

	const app = await deps.loadApp(ctx.registrationId);
	if (!app) return;
	const [owner, name] = ctx.repository.fullName.split("/");
	const repo: GitRepoRef = {
		installationId: ctx.delivery.installationId ?? "",
		repositoryId: ctx.repository.providerRepoId,
		owner: owner ?? "",
		name: name ?? "",
	};
	const host = await deps.host(app, repo);
	if (!host) return;
	// One check per head: the first report creates it, every later one moves the same check forward.
	let checkId = row.checkRunId;
	const report = async (input: CheckSummaryInput): Promise<void> => {
		const id = await reportCheck(host, repo, pr.head.sha, checkId, row.id, input);
		if (id && id !== checkId) {
			checkId = id;
			await deps.recordCheckRun(row.id, pr.head.sha, id);
		}
	};

	// §4.6: a head from another repository is never planned and never receives a token.
	if (isFork) {
		await report({ outcome: "fork" });
		return;
	}

	const atHead = await host.readFile({ repo, path: project.designPath, ref: pr.head.sha });
	if (!atHead.ok) throw new Error(`reading the design file at the head failed: ${atHead.reason}`);
	const atBase = await host.readFile({ repo, path: project.designPath, ref: pr.base.ref });
	if (!atBase.ok) throw new Error(`reading the design file at the base failed: ${atBase.reason}`);
	if (atHead.value === null) {
		if (atBase.value !== null) await report({ outcome: "file_removed" });
		return;
	}
	if (atBase.value !== null && atBase.value.blobSha === atHead.value.blobSha) return;

	const installedBy = await deps.installedBy(ctx.installation.gitInstallationId);
	const actor = installedBy ? await deps.loopActor(installedBy, project.orgId) : null;
	if (!actor) {
		await report({ outcome: "no_actor" });
		return;
	}

	const valuesFiles: Record<string, string> = {};
	for (const relative of valuesFilePaths(atHead.value.content) ?? []) {
		const path = valuesFileRepoPath(project.designPath, relative);
		if (path === null) continue; // the job refuses a path outside the repository by name
		const file = await host.readFile({ repo, path, ref: pr.head.sha });
		if (!file.ok) throw new Error(`reading a values file at the head failed: ${file.reason}`);
		if (file.value) valuesFiles[relative] = file.value.content;
	}

	const queued = await deps.enqueueDesignFilePlan(actor, {
		projectId: project.projectId,
		pullRequestId: row.id,
		headSha: pr.head.sha,
		content: atHead.value.content,
		valuesFiles,
	});
	if (!queued) {
		await report({ outcome: "no_actor" });
		return;
	}
	// Only a NEW job opens the check. A redelivery, an `edited` title or a reopen of a head already
	// queued must not move a check that may already have completed back to in progress.
	if (queued.created) await report({ outcome: "planning" });
}
