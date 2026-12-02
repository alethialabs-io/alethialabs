// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/webhooks/github` — where GitHub delivers the console's App webhooks (the manifest's
// `hook_attributes.url`, lib/git/github-app/manifest.ts). Public: every delivery is verified against
// the App's webhook secret over its raw body before anything reads it, and claimed once by its
// delivery id. The work is in lib/git/webhooks/receive.ts.

import { receiveGitHubWebhook } from "@/lib/git/webhooks/receive";
// Registers the installation lifecycle handlers with the dispatcher. Each handler module registers
// itself on import, so the route's bundle holds every handler it dispatches to.
import "@/lib/git/webhooks/installation-events";
// Registers the pull-request loop's `pull_request` handler (GIT-G5).
import "@/lib/git/pr-loop/webhook";
// Registers the re-scan on push's `push` handler (GIT-G12).
import "@/lib/git/rescan/webhook";

// node:crypto HMAC verification needs the Node runtime, not edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Receives one GitHub App webhook delivery. */
export async function POST(req: Request): Promise<Response> {
	return receiveGitHubWebhook(req);
}
