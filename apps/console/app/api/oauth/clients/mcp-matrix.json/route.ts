// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Client ID Metadata Document of the `pnpm mcp:matrix --login` client (#7995). The URL of this
// route IS the client's id: the authorization server fetches it when the matrix starts an
// authorization, and reads the client's name, redirect URI and scope ceiling from it. What the
// document says and why is in lib/agents/mcp-matrix-client.ts.
//
// Public, unauthenticated and GET-only, like the other discovery documents: it names a client, it
// grants nothing. 404 when this deployment has no MCP endpoint, or when its origin is not https,
// because a CIMD client id must be an https URL and a document naming any other id is one the
// provider would refuse.

import { NextResponse } from "next/server";
import { mcpResourceUrl } from "@/lib/auth";
import { mcpMatrixClientMetadata } from "@/lib/agents/mcp-matrix-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Serves the matrix client's metadata document for this console's origin. */
export function GET(): NextResponse {
	const origin = mcpResourceUrl === null ? null : new URL(mcpResourceUrl).origin;
	if (origin === null || !origin.startsWith("https://")) {
		return NextResponse.json({ error: "not_found" }, { status: 404 });
	}
	// The provider caches a fetched document as its Cache-Control allows, so an hour bounds how long
	// a change to it takes to reach a running console.
	return NextResponse.json(mcpMatrixClientMetadata(origin), {
		headers: { "Cache-Control": "public, max-age=3600" },
	});
}
