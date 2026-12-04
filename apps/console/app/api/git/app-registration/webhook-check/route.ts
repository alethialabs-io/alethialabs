// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/git/app-registration/webhook-check` — "Check again" (GIT-G8): asks GitHub to redeliver
// the App's ping and waits a bounded time for a signature-verified receipt
// (lib/git/app-registration/webhook-check.ts). Instance admins in a browser session only, on a
// self-hosted console that has a registration.

import { deploymentMode } from "@/lib/billing/config";
import { GitHubAppNotConfiguredError } from "@/lib/git/github-app/credentials";
import { actorOrAnswer, json, requireJson } from "@/lib/git/app-registration/http";
import { isInstanceAdmin } from "@/lib/git/app-registration/instance-admins";
import { readRegistrationSummary } from "@/lib/git/app-registration/store";
import { checkWebhook, loadRegistrationCredentials } from "@/lib/git/app-registration/webhook-check";
import { log } from "@/lib/observability/log";

export const dynamic = "force-dynamic";
// node:crypto signs the App JWT.
export const runtime = "nodejs";

/** Checks the App's webhook. */
export async function POST(req: Request): Promise<Response> {
	if (deploymentMode() === "hosted") return json(404, { error: "Not found." });
	const notJson = requireJson(req);
	if (notJson) return notJson;
	const who = await actorOrAnswer();
	if ("answer" in who) return who.answer;
	if (who.actor.credential !== "session" || !(await isInstanceAdmin(who.actor.userId))) {
		return json(403, { error: "Only an instance admin can check this instance's GitHub App." });
	}
	const registration = await readRegistrationSummary();
	if (!registration) return json(404, { error: "This instance has no GitHub App yet." });
	try {
		const app = await loadRegistrationCredentials(registration.id);
		if (!app) return json(404, { error: "This instance has no GitHub App yet." });
		return json(200, { webhook: await checkWebhook(app) });
	} catch (err) {
		if (!(err instanceof GitHubAppNotConfiguredError)) throw err;
		log.error("[github-app] the stored App registration cannot be read", { err, registrationId: registration.id });
		return json(500, { error: "The stored GitHub App cannot be read. See the console log." });
	}
}
