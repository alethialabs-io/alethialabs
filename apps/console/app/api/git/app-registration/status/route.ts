// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `GET /api/git/app-registration/status` — this instance's GitHub App setup, as the person asking may
// see it (GIT-G8; lib/git/app-registration/status.ts says who sees what). Read-only, no secret.

import { actorOrAnswer, json } from "@/lib/git/app-registration/http";
import { readGitHubAppSetupStatus } from "@/lib/git/app-registration/status";

export const dynamic = "force-dynamic";

/** Reads the setup status. */
export async function GET(): Promise<Response> {
	const who = await actorOrAnswer();
	if ("answer" in who) return who.answer;
	return json(200, await readGitHubAppSetupStatus(who.actor.userId));
}
