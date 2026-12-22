// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { handlePairingRedeem } from "@/lib/connectors/pairing-redeem";

// Never cached, never prerendered: every call is a one-time redeem.
export const dynamic = "force-dynamic";

/**
 * `POST /api/connectors/pair` — a connector setup script hands back the public ids it created, with
 * the one-time code from the connect sheet's command. Unauthenticated by design (it is called from
 * the customer's cloud shell); the decision and its reasons are lib/connectors/pairing-redeem.ts.
 */
export async function POST(request: Request): Promise<Response> {
	return handlePairingRedeem(request);
}
