// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { publicPreflight, serverCardResponse } from "@/lib/ai/agent-discovery/responses";

// Node runtime: the card reads the auth configuration for this deployment's MCP endpoint.
export const runtime = "nodejs";

/**
 * Public: the MCP Server Card, at `<mcp url>/server-card` (the location the Server Card extension
 * reserves) and at `/.well-known/mcp.json` (next.config.ts rewrites it here). No session or token.
 */
export function GET(request: Request) {
	return serverCardResponse(request);
}

/** CORS preflight. */
export function OPTIONS() {
	return publicPreflight();
}
