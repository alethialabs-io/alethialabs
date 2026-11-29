// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One GitHub App webhook delivery, end to end (spec git-app-pr-loop.md §4.4, §4.6, GIT-G2):
// verify → claim → dispatch → record, and the HTTP answer GitHub sees.
//
// THE ORDER IS THE SECURITY. Nothing is written before the signature over the raw body matched: a
// bad or missing signature is a 401 and leaves no row. A verified delivery is claimed under its
// delivery id before its handler runs, so a repeated delivery is acknowledged without running it
// again. Only then is the tenant resolved, from the installation id inside the verified payload
// (dispatch.ts).
//
// THE ANSWERS. 401: unsigned or wrongly signed. 400: signed, but missing its delivery id or event, or
// not a JSON object. 503: this console has no GitHub App, so it cannot verify anything. 200: claimed
// and handled, deliberately ignored, or a duplicate. 500: the handler failed; the row is `failed`, so
// a redelivery from GitHub's delivery log is claimed and run again.

import {
	type GitHubAppCredentials,
	GitHubAppNotConfiguredError,
	loadAppCredentials,
} from "@/lib/git/github-app/credentials";
import type { WebhookRefusalReason } from "@/lib/git/provider/git-provider";
import { log } from "@/lib/observability/log";
import { claimDelivery, recordDeliveryOutcome } from "./deliveries";
import { dispatchDelivery } from "./dispatch";
import { verifyGitHubWebhook } from "./verify";

/** The collaborators of {@link receiveGitHubWebhook}, replaceable in tests. */
export interface ReceiveDeps {
	loadApp: () => Promise<GitHubAppCredentials | null>;
	claim: typeof claimDelivery;
	dispatch: typeof dispatchDelivery;
	record: typeof recordDeliveryOutcome;
}

const defaultDeps: ReceiveDeps = {
	loadApp: loadAppCredentials,
	claim: claimDelivery,
	dispatch: dispatchDelivery,
	record: recordDeliveryOutcome,
};

/** The refusals that mean "not from GitHub's App": answered 401. The rest are a malformed delivery. */
const UNAUTHENTICATED: ReadonlySet<WebhookRefusalReason> = new Set(["missing_signature", "bad_signature"]);

/** A JSON answer with `status`. */
function answer(status: number, body: Record<string, string | boolean>): Response {
	return Response.json(body, { status });
}

/**
 * Receives one delivery. Never throws: every failure is an HTTP answer, and a handler failure is
 * recorded on the delivery's row.
 */
export async function receiveGitHubWebhook(req: Request, deps: ReceiveDeps = defaultDeps): Promise<Response> {
	let app: GitHubAppCredentials | null;
	try {
		app = await deps.loadApp();
	} catch (err) {
		if (!(err instanceof GitHubAppNotConfiguredError)) throw err;
		log.error("[github-webhook] the GitHub App is misconfigured", { err });
		app = null;
	}
	if (!app) return answer(503, { error: "github_app_not_configured" });

	const rawBody = new Uint8Array(await req.arrayBuffer());
	const verified = verifyGitHubWebhook({ rawBody, headers: req.headers }, app.webhookSecret);
	if (!verified.ok) {
		return answer(UNAUTHENTICATED.has(verified.reason) ? 401 : 400, { error: verified.reason });
	}
	const { delivery } = verified;

	const claim = await deps.claim(delivery, app.registrationId);
	if (!claim.claimed) return answer(200, { received: true, duplicate: true });

	try {
		const result = await deps.dispatch(delivery, app.registrationId);
		await deps.record(claim.id, result.outcome, result.installation);
		return answer(200, result.outcome === "ignored" ? { received: true, ignored: result.reason } : { received: true });
	} catch (err) {
		log.error("[github-webhook] handling a delivery failed", {
			err,
			delivery: delivery.deliveryId,
			event: delivery.event,
			action: delivery.action,
		});
		await deps.record(claim.id, "failed", null).catch((recordErr: unknown) => {
			log.error("[github-webhook] recording a failed delivery failed", { err: recordErr, delivery: delivery.deliveryId });
		});
		return answer(500, { error: "handler_failed" });
	}
}
