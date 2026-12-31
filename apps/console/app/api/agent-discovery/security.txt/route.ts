// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { publicPreflight, securityTxtResponse } from "@/lib/ai/agent-discovery/responses";

// Per request: whether this is the hosted service is deployment configuration, not known at build time.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Public: `/.well-known/security.txt` (next.config.ts rewrites it here). No session or token. */
export function GET() {
	return securityTxtResponse();
}

/** CORS preflight. */
export function OPTIONS() {
	return publicPreflight();
}
