// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/git/app-registration/cancel` — "Start over" (GIT-G8): ends the setup the caller has in
// progress. A callback that still arrives for it answers `state_used` and exchanges nothing.

import { actorOrAnswer, json, refusalAnswer, requireJson } from "@/lib/git/app-registration/http";
import { cancelRegistration } from "@/lib/git/app-registration/start";

export const dynamic = "force-dynamic";

/** Ends the caller's setup in progress. */
export async function POST(req: Request): Promise<Response> {
	const notJson = requireJson(req);
	if (notJson) return notJson;
	const who = await actorOrAnswer();
	if ("answer" in who) return who.answer;
	const cancelled = await cancelRegistration(who.actor);
	return cancelled.ok ? json(200, { cancelled: true }) : refusalAnswer(cancelled.refusal);
}
