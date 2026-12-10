// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Client ID Metadata Document of the B3 agent-path run (#9247). The URL of this route IS the
// client's id. What the document says and why is in lib/agents/agent-path-client.ts; the serving
// rules are the matrix client's (../mcp-matrix.json/route.ts): public, GET-only, and 404 when this
// deployment has no MCP endpoint or its origin is not https.

import { NextResponse } from "next/server";
import { mcpResourceUrl } from "@/lib/auth";
import { agentPathClientMetadata } from "@/lib/agents/agent-path-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Serves the agent-path client's metadata document for this console's origin. */
export function GET(): NextResponse {
	const origin = mcpResourceUrl === null ? null : new URL(mcpResourceUrl).origin;
	if (origin === null || !origin.startsWith("https://")) {
		return NextResponse.json({ error: "not_found" }, { status: 404 });
	}
	return NextResponse.json(agentPathClientMetadata(origin), {
		headers: { "Cache-Control": "public, max-age=3600" },
	});
}
