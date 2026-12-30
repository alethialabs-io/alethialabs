// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { openAiAppsChallengeResponse } from "@/lib/ai/agent-discovery/responses";

// Read the token from the environment on every request, never at build time: it is issued after the
// image is built and set in the deployment's configuration.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Public: OpenAI's domain-verification token at `/.well-known/openai-apps-challenge`
 * (next.config.ts rewrites it here), or a 404 when `OPENAI_APPS_CHALLENGE_TOKEN` is not set.
 */
export function GET() {
	return openAiAppsChallengeResponse();
}
