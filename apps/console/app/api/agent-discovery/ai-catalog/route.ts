// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { aiCatalogResponse, publicPreflight } from "@/lib/ai/agent-discovery/responses";

// Node runtime: the catalog reads the auth configuration for this deployment's MCP endpoint.
export const runtime = "nodejs";

/**
 * Public: the AI Catalog at `/.well-known/ai-catalog.json` (next.config.ts rewrites it here). No
 * session or token.
 */
export function GET(request: Request) {
	return aiCatalogResponse(request);
}

/** CORS preflight. */
export function OPTIONS() {
	return publicPreflight();
}
