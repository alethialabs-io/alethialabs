// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { renderAgentsMd } from "@/lib/ai/agent-discovery/documents";
import { discoveryOrigins, publicPreflight, publicText } from "@/lib/ai/agent-discovery/responses";

// Node runtime: the document reads the MCP tool contract and the auth configuration.
export const runtime = "nodejs";

/** Public `/AGENTS.md` (next.config.ts rewrites the root path here): how an agent works with Alethia. */
export function GET(request: Request) {
	return publicText(renderAgentsMd(discoveryOrigins(request.url)), "text/markdown; charset=utf-8");
}

/** CORS preflight. */
export function OPTIONS() {
	return publicPreflight();
}
