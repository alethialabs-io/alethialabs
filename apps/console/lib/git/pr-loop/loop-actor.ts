// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO the pull-request loop acts as (spec git-app-pr-loop.md §4.4, GIT-G5).
//
// A webhook has no session, and the person who opened the pull request need not be an Alethia user
// at all. The loop therefore acts as the person who bound the installation to the org — the
// installation's `installed_by` — re-resolved on every use through `getActiveScope`, so the loop holds
// exactly that person's grants in that org TODAY: someone who left the org, or lost the right to plan,
// takes the loop's ability with them, and the check says so (`no_actor`).
//
// The credential kind is `cli_session`: "a person's own grant, held by a program; nobody need be
// present" (lib/authz/types.ts). For that kind the approvals table requires nothing for a plan and an
// APPROVAL for every deploy (lib/approvals/policy.ts), which is the rule the loop must keep: it plans,
// and it never applies on its own say.

import { actorWithCredential } from "@/lib/authz/actor-credential";
import type { Actor } from "@/lib/authz/types";
import { getActiveScope } from "@/lib/auth/scope";

/**
 * The actor the loop uses for an installation bound to `orgId` by `installedBy`, or null when that
 * person no longer resolves into that org.
 */
export async function loopActor(installedBy: string, orgId: string): Promise<Actor | null> {
	const scope = await getActiveScope(installedBy, orgId);
	if (scope.orgId !== orgId || scope.readOnly) return null;
	return actorWithCredential(scope, "cli_session");
}
