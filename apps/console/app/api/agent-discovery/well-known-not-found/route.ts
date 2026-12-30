// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { publicPreflight } from "@/lib/ai/agent-discovery/responses";

/**
 * Every `/.well-known/` path this console does not serve (next.config.ts rewrites the rest here,
 * after the documents it does serve). Without it the `/{org}` wildcard answered such a path with the
 * sign-in page, so a path such as `/.well-known/agent-card.json` read as an HTML page with status 200 to a directory
 * that indexes from it. A crawler or client needs a plain 404 to know the document is not here.
 */
function notFound(): Response {
	return Response.json(
		{ error: "not_found", message: "This site does not serve this /.well-known/ document." },
		{ status: 404, headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" } },
	);
}

/** Any method: the answer is the same 404. */
export function GET() {
	return notFound();
}

/** A HEAD probe gets the same status. */
export function HEAD() {
	return notFound();
}

/** CORS preflight. */
export function OPTIONS() {
	return publicPreflight();
}
