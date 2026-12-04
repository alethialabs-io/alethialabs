// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/git/app-registration/start` — starts this self-hosted console's GitHub App setup
// (GIT-G8, #6882). Body: `{ owner: { kind: "personal" } | { kind: "organization", login }, name,
// orgSlug }`. Answers the github.com URL to POST the manifest to and the manifest itself; the sheet
// submits them as a form. Refused unless the caller is an instance admin in a browser session on a
// self-hosted console with a usable address (lib/git/app-registration/start.ts).

import { actorOrAnswer, json, refusalAnswer, requireJson } from "@/lib/git/app-registration/http";
import { startRegistration } from "@/lib/git/app-registration/start";
import { registrationStartSchema } from "@/lib/git/app-registration/state";

export const dynamic = "force-dynamic";

/** Starts a setup. */
export async function POST(req: Request): Promise<Response> {
	const notJson = requireJson(req);
	if (notJson) return notJson;
	const who = await actorOrAnswer();
	if ("answer" in who) return who.answer;
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return json(400, { error: "The body is not JSON." });
	}
	const parsed = registrationStartSchema.safeParse(body);
	if (!parsed.success) {
		return json(400, { error: parsed.error.issues[0]?.message ?? "Invalid request.", reason: "invalid_input" });
	}
	const started = await startRegistration(who.actor, parsed.data);
	return started.ok ? json(200, started.launch) : refusalAnswer(started.refusal);
}
