// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Writing the "Alethia sync" check on a merge commit (spec git-app-pr-loop.md §4.3, §4.6, GIT-G6). One
// writer for the sync itself (sync.ts) and for the later moves of its fallback (refresh.ts), so both
// update the SAME check run rather than stacking a second one on the commit. Each report is also kept
// on the sync's job for the board (recorded.ts, #6937).

import { log } from "@/lib/observability/log";
import type { SyncHost } from "./host";
import { recordSyncReport } from "./recorded";
import type { MergedPullRequest } from "./store";
import { renderSyncCheck, SYNC_CHECK_NAME, type SyncCheckInput } from "./summary";

/** Sets the "Alethia sync" check on the merge commit, moving the existing one forward when there is one. */
export async function reportSync(host: SyncHost, pr: MergedPullRequest, input: SyncCheckInput): Promise<void> {
	const out = renderSyncCheck(input);
	const checkId = await host.findCheck(pr.repo, pr.mergeSha, SYNC_CHECK_NAME);
	const res = await host.setCheck({
		repo: pr.repo,
		headSha: pr.mergeSha,
		name: SYNC_CHECK_NAME,
		state: out.conclusion === null ? { status: "in_progress" } : { status: "completed", conclusion: out.conclusion },
		title: out.title,
		summary: out.summary,
		externalId: pr.pullRequestId,
		...(checkId ? { checkId } : {}),
	});
	if (!res.ok) log.warn("[git-sync] setting the sync check failed", { reason: res.reason, repository: pr.repo.repositoryId });
	// The same input, kept for the board (recorded.ts): the reason, the check run, the time.
	await recordSyncReport(
		{ pullRequestId: pr.pullRequestId, mergeSha: pr.mergeSha, projectId: pr.project.projectId },
		input,
		res.ok ? res.value.checkId : (checkId ?? null),
	);
}
