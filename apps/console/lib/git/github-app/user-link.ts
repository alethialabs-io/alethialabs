// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub user ↔ Alethia user mapping (spec §4.5). It is not a table of its own: Better Auth
// already keeps one `account` row per linked GitHub sign-in, with `providerId = "github"` and
// `accountId` the GitHub user's NUMERIC id (Better Auth stores the provider profile's `id`; see
// `mapProfileToUser` in lib/auth/index.ts for the GitHub provider's registration). A login is not
// used: it can be renamed and then claimed by someone else, while the id cannot.
//
// Who calls it: deciding whether a merge counts as an approval needs the merger to be a person linked
// to an Alethia user (GIT-G6). A GitHub user with no linked account maps to null, and the caller
// treats that as "unlinked" — never as anyone in particular.

import { and, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { account } from "@/lib/db/schema";
import { isGitHubId } from "./app-client";

/** Better Auth's provider id for a GitHub sign-in. */
export const GITHUB_AUTH_PROVIDER_ID = "github";

/**
 * The Alethia user linked to a GitHub user id, or null when none is (or the id is not a GitHub id).
 * Should two users ever carry the same GitHub account — Better Auth does not allow it, but nothing in
 * the schema forbids it — the answer is null rather than either of them.
 */
export async function alethiaUserForGitHubUser(githubUserId: string): Promise<string | null> {
	if (!isGitHubId(githubUserId)) return null;
	const rows = await getServiceDb()
		.select({ userId: account.userId })
		.from(account)
		.where(and(eq(account.providerId, GITHUB_AUTH_PROVIDER_ID), eq(account.accountId, githubUserId)))
		.limit(2);
	const users = new Set(rows.map((r) => r.userId));
	if (users.size !== 1) return null;
	const [only] = users;
	return only ?? null;
}
