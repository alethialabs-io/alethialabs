// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Evidence checking (spec git-app-pr-loop.md §4.1): the model says WHICH file and WHAT text shows a
// need; this module decides whether that is true. A cited path must be a file in the scanned digest,
// and the line is found by locating the quoted signal in that file's content. Nothing the model says
// about a line is used. Evidence that cannot be located is kept, marked `verified: false`, so a reader
// is told it is unconfirmed rather than shown less than the model claimed.

import type { ProposalEvidence } from "@/lib/proposals/contract";
import type { RepoDigest, RepoFile } from "@/types/jsonb.types";
import type { NeedEvidenceClaim } from "./schema";

/** Every file whose content the digest carries, by path. A path listed twice keeps its first copy. */
export function digestFiles(digest: RepoDigest): Map<string, string> {
	const files = new Map<string, string>();
	const groups: (RepoFile[] | undefined)[] = [
		digest.manifests,
		digest.dockerfiles,
		digest.compose,
		digest.k8s_manifests,
		digest.ci_configs,
		digest.env_examples,
	];
	for (const group of groups) {
		for (const f of group ?? []) if (!files.has(f.path)) files.set(f.path, f.content);
	}
	return files;
}

/** The 1-based line `signal` starts on in `content`, or null when it is not there (or is blank). */
export function locateSignal(content: string, signal: string): number | null {
	const wanted = signal.trim();
	if (wanted === "") return null;
	const at = content.indexOf(wanted);
	if (at === -1) return null;
	let line = 1;
	for (let i = 0; i < at; i++) if (content.charCodeAt(i) === 10) line++;
	return line;
}

/**
 * Checks the model's evidence claims against the digest they were made about. Each claim becomes
 * one {@link ProposalEvidence}: `verified` with the located `line` when the path is a digest file
 * and the signal is in it; otherwise unverified and without a line.
 */
export function verifyEvidence(
	repoUrl: string,
	files: ReadonlyMap<string, string>,
	claims: readonly NeedEvidenceClaim[],
): ProposalEvidence[] {
	return claims.map((claim) => {
		const content = files.get(claim.path);
		const line = content === undefined ? null : locateSignal(content, claim.signal);
		return line === null
			? { repo_url: repoUrl, path: claim.path, signal: claim.signal, verified: false }
			: { repo_url: repoUrl, path: claim.path, line, signal: claim.signal, verified: true };
	});
}
