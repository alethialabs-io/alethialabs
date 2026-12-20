// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The HTTP side of the public agent documents: which origin they name, and the headers every one of
// them is served with. The routes are thin; the content is `documents.ts` and `server-card.ts`.

import "server-only";
import { mcpResourceUrl } from "@/lib/auth";
import type { DiscoveryOrigins } from "./documents";
import { buildServerCard, SERVER_CARD_MEDIA_TYPE } from "./server-card";

/**
 * Public, read-only documents that browser-hosted agents fetch cross-origin, so they carry open CORS
 * (the Server Card extension's discovery guidance says the same) and a short public cache.
 */
const PUBLIC_HEADERS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, HEAD, OPTIONS",
	"access-control-allow-headers": "Content-Type, If-None-Match",
	"cache-control": "public, max-age=3600",
};

/**
 * The origins the documents name. The canonical MCP resource (built from the configured base URL)
 * wins over the request's own URL, which behind a proxy can be an internal address.
 */
export function discoveryOrigins(requestUrl: string): DiscoveryOrigins {
	const origin = mcpResourceUrl === null ? new URL(requestUrl).origin : new URL(mcpResourceUrl).origin;
	return { origin, mcpUrl: mcpResourceUrl };
}

/** A public text document with `contentType`. */
export function publicText(body: string, contentType: string): Response {
	return new Response(body, { headers: { ...PUBLIC_HEADERS, "content-type": contentType } });
}

/** The answer to a CORS preflight for any of the public documents. */
export function publicPreflight(): Response {
	return new Response(null, { status: 204, headers: { ...PUBLIC_HEADERS, "access-control-max-age": "86400" } });
}

/**
 * The MCP Server Card. Sent as the extension's media type when the client asks for it, else as
 * plain JSON. A 404 when this deployment serves no MCP endpoint, so no card points at nothing.
 */
export function serverCardResponse(request: Request): Response {
	if (mcpResourceUrl === null) {
		return new Response(JSON.stringify({ error: "not_found" }), {
			status: 404,
			headers: { ...PUBLIC_HEADERS, "content-type": "application/json" },
		});
	}
	const wantsCardType = (request.headers.get("accept") ?? "").includes(SERVER_CARD_MEDIA_TYPE);
	return publicText(
		JSON.stringify(buildServerCard(mcpResourceUrl), null, 2),
		wantsCardType ? SERVER_CARD_MEDIA_TYPE : "application/json",
	);
}
