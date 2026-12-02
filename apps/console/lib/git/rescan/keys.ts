// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The key that makes a re-scan on push happen once per pushed commit, and lets its end be recognised
// (spec git-app-pr-loop.md §4.8, GIT-G12).
//
// A re-scan is an ordinary repository scan, queued through `scanRepo` (app/server/actions/scanner.ts)
// as the loop's actor, with a caller-chosen idempotency key:
//
//   `git-rescan-scan:<project id>:<source repo row id>:<commit sha>`
//
// `scanRepo` never stores that text. It stores a SHA-256 over the org, the person and the key
// (`scanKeyHash` there: `scan:<org>:<user>:<key>`), so a second push of the same commit queues nothing
// and books no usage. A scan has no project, so its end cannot read the project back out of the job;
// {@link rescanScanStoredKey} computes the same hash, and the end recognises a re-scan by recomputing
// it for each candidate source — the way the sync recognises its PLAN (lib/git/sync/keys.ts). The
// commit is the scan's own `config_snapshot.ref`, so nothing has to be guessed.
//
// THE HASH IS A COPY of `scanKeyHash`, which cannot be imported: it lives in a "use server" module,
// whose exports must be async server actions. tests/lib/git/rescan/keys.test.ts pins the formula, and
// a change to either side without the other makes every re-scan end unrecognised (it fails closed:
// nothing is opened).

import { createHash } from "node:crypto";

/** The prefix of a re-scan's scan key. Distinct from every other key `scanRepo` is handed. */
const RESCAN_SCAN_PREFIX = "git-rescan-scan";

/** A full commit id, as GitHub sends it and `project_source_repos.last_scanned_sha` stores it. */
export const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The idempotency key the re-scan of source `sourceId` of `projectId` at commit `sha` is queued with. */
export function rescanScanKey(projectId: string, sourceId: string, sha: string): string {
	return `${RESCAN_SCAN_PREFIX}:${projectId}:${sourceId}:${sha}`;
}

/**
 * What `jobs.idempotency_key` holds for that scan when `userId` of `orgId` queued it: the hash
 * `scanKeyHash` stores.
 */
export function rescanScanStoredKey(orgId: string, userId: string, projectId: string, sourceId: string, sha: string): string {
	return createHash("sha256").update(`scan:${orgId}:${userId}:${rescanScanKey(projectId, sourceId, sha)}`).digest("hex");
}
