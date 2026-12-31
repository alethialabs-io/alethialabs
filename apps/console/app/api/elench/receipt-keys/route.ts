// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The PUBLIC receipt-signing keys of this control plane, served at
// `/.well-known/alethia-receipt-keys.json` (next.config.ts rewrites it here). A person who holds a
// receipt file and has no account runs `alethia verify receipt --file`, which reads this document
// to bind the receipt's key_id to a key the platform publishes.
//
// Public, unauthenticated, GET-only, like the OIDC JWKS (app/api/oidc/jwks). What it may serve is
// exactly platformKeyEntries(): the public half of the current platform key and the retired public
// keys, each with its key id. It reads no database, no cookie and no request field, so it holds no
// tenant data and answers every caller the same. Organization keys are NOT here: they belong to one
// organization and stay behind sign-in at /api/cli/signing-keys, which takes its platform entries
// from the same function, so the two cannot disagree.
//
// No rate limit of its own: the answer is a constant computed from process memory, cheaper than the
// database round trip the shared limiter would cost, and the shared Cache-Control lets the edge
// answer repeats.

import { NextResponse } from "next/server";
import { platformKeyEntries } from "@/lib/evidence/platform-key";

export const dynamic = "force-dynamic";

/** Headers for every answer: cacheable by anyone, readable from any origin, never sniffed. */
const HEADERS = {
	"Cache-Control": "public, max-age=300",
	"Access-Control-Allow-Origin": "*",
	"X-Content-Type-Options": "nosniff",
};

/** Serves the platform's public receipt-signing keys, or 404 when this deployment signs nothing. */
export async function GET() {
	const signing_keys = platformKeyEntries();
	if (signing_keys.length === 0) {
		return NextResponse.json(
			{ error: "this deployment does not sign evidence receipts" },
			{ status: 404, headers: HEADERS },
		);
	}
	return NextResponse.json({ signing_keys }, { headers: HEADERS });
}
