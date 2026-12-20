// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { renderRootLlmsTxt } from "@/lib/ai/agent-discovery/documents";
import { discoveryOrigins, publicPreflight, publicText } from "@/lib/ai/agent-discovery/responses";

// Node runtime: the document reads the MCP tool contract and the auth configuration.
export const runtime = "nodejs";

/** Public `/llms.txt` (next.config.ts rewrites the root path here): the index for AI agents. */
export function GET(request: Request) {
	return publicText(renderRootLlmsTxt(discoveryOrigins(request.url)), "text/plain; charset=utf-8");
}

/** CORS preflight. */
export function OPTIONS() {
	return publicPreflight();
}
