// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which bot credential covers a repository (#9434). A GitLab credential covers its group or project
// and everything below it; a Bitbucket credential covers the repositories of its workspace. The path
// is read from the repository URL the caller's route has already resolved to that provider's host, so
// the host is not checked again here.

import type { GitProvider } from "@/lib/db/schema";

/**
 * The lowercased path segments a git remote names, `.git` dropped from the last one, or null when it
 * has fewer than two. Reads the `https://`, `ssh://` and scp-style `git@host:path` forms the host
 * resolver accepts. GitLab and Bitbucket compare paths without case, so the comparison here does too.
 */
export function repoPathSegments(repoUrl: string): string[] | null {
	const trimmed = repoUrl.trim();
	let path: string;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		try {
			path = new URL(trimmed).pathname;
		} catch {
			return null;
		}
	} else {
		const colon = trimmed.indexOf(":");
		if (colon < 0) return null;
		path = trimmed.slice(colon + 1);
	}
	const parts = path
		.replace(/^\/+|\/+$/g, "")
		.split("/")
		.map((p) => p.toLowerCase());
	const last = parts.length - 1;
	parts[last] = (parts[last] ?? "").replace(/\.git$/, "");
	if (parts.length < 2 || parts.some((p) => p === "" || p === "." || p === "..")) return null;
	return parts;
}

/**
 * A GitLab group or project path, or a Bitbucket workspace slug, as a credential stores it: trimmed,
 * slashes at either end dropped, lowercased. Null when it is empty, or has an empty, `.` or `..`
 * segment (a Bitbucket workspace is a single segment).
 */
export function normalizeNamespace(provider: GitProvider, raw: string): string | null {
	const value = raw.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
	if (!value) return null;
	const parts = value.split("/");
	if (parts.some((p) => p === "" || p === "." || p === ".." || !/^[a-z0-9_.-]+$/.test(p))) return null;
	if (provider === "bitbucket" && parts.length !== 1) return null;
	return value;
}

/**
 * Whether a credential over `namespace` covers the repository at `segments`. GitLab: the repository is
 * the namespace itself (a project token) or below it (a group token, any depth of subgroups).
 * Bitbucket: the repository is `<workspace>/<slug>`, exactly two segments.
 */
export function namespaceCovers(provider: GitProvider, namespace: string, segments: readonly string[]): boolean {
	const path = segments.join("/");
	if (provider === "bitbucket") return segments.length === 2 && segments[0] === namespace;
	if (provider === "gitlab") return path === namespace || path.startsWith(`${namespace}/`);
	return false;
}
