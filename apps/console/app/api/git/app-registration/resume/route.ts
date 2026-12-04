// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/git/app-registration/resume` — "Open GitHub again" (GIT-G8): the same link and state for
// the setup the caller has in progress, so a closed tab or a name GitHub refused can be retried until
// the hour is up. Only the person who started it gets it.

import { actorOrAnswer, json, refusalAnswer, requireJson } from "@/lib/git/app-registration/http";
import { resumeRegistration } from "@/lib/git/app-registration/start";

export const dynamic = "force-dynamic";

/** Re-opens the caller's setup in progress. */
export async function POST(req: Request): Promise<Response> {
	const notJson = requireJson(req);
	if (notJson) return notJson;
	const who = await actorOrAnswer();
	if ("answer" in who) return who.answer;
	const resumed = await resumeRegistration(who.actor);
	return resumed.ok ? json(200, resumed.launch) : refusalAnswer(resumed.refusal);
}
